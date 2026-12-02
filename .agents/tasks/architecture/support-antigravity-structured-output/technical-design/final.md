# Technical Solution: Antigravity Structured Output via Resident `stream-json`

## Summary

Add native structured-output support (`AgentRuntimeCreateContext.outputSchema`)
to `@excitedjs/agent-runtime-antigravity` by routing `outputSchema` runtime
creations to a small, focused resident `StreamJsonRuntime` backed by
`agy --input-format stream-json --output-format stream-json --json-schema <JSON>`.
No new user-visible config fields, no Core changes, and no changes to `tmux` or
`acp` behavior when `outputSchema` is absent.

## Owning Components and Design

All implementation changes live inside `/packages/agent-runtime/antigravity/`:

1. **`src/provider.ts`**
   - Remove the unconditional `outputSchema` rejection.
   - Keep `systemPrompt.replace`-without-`append` rejection unchanged.
   - When `context.outputSchema !== undefined`:
     - Validate that `context.outputSchema['type'] === 'object'`; otherwise throw
       `unsupportedFeatureError('outputSchema', 'Antigravity --json-schema requires a root JSON Schema with "type": "object"')`.
     - Build additive `.agents/` customizations via `prepareNativeCustomizations(context)`.
     - Return `new StreamJsonRuntime(context, options, context.outputSchema)`.
   - When `context.outputSchema === undefined`: unchanged (`AcpRuntime` or
     `TmuxRuntime` per `config.transport`).

2. **`src/native-customizations.ts`**
   - Change the `.agents/mcp_config.json` and `.agents/rules/dreamux.md`
     materialization condition from `context.config.transport === 'tmux'` to
     `context.config.transport === 'tmux' || context.outputSchema !== undefined`.
   - Reason: unlike ACP (which passes MCP descriptors and
     `_meta.antigravity.systemPrompt.append` in `session/new`), headless
     `stream-json` receives additive skills, MCP config, and `always_on` rules
     through `--add-dir` exactly like `tmux`.

3. **`src/stream-json/protocol.ts`** (pure, no IO)
   - `LineBuffer`: incremental NDJSON line framer (`push(chunk)`, `flush()`),
     stripping trailing `\r` and dropping blank lines.
   - `encodeUserMessage(text: string): string`: returns
     `JSON.stringify({ event: 'user', message: { content: text } }) + '\n'`.
   - `parseStreamEvent(line: string): StreamEvent`: forward-tolerant parser
     reading only the fields Dreamux consumes:
     - `init`: `{ kind: 'init', conversationId: string | null }` (from top-level
       `conversation_id`).
     - `result`: `{ kind: 'result', conversationId: string | null, status: string | null, finishedReason: string | null, error: string | null, hasStructuredOutput: boolean, structuredOutputJson: string | null }`.
       - `hasStructuredOutput` is true iff `'structured_output' in resultObj && resultObj['structured_output'] !== undefined`.
       - `structuredOutputJson` is `JSON.stringify(resultObj['structured_output'])`
         when `hasStructuredOutput` is true, else `null`. Never falls back to
         free-form `response`.
     - Any unknown event (`step_update`, future event types): `{ kind: 'other' }`.
     - Invalid JSON or non-object line: `{ kind: 'parse_error', raw: line }`.

4. **`src/stream-json/runtime.ts`** (`StreamJsonRuntime implements AgentRuntime`)
   - **Process ownership**: owns one `SupervisedChild` (`kind: 'spawn'`,
     `stdio: ['pipe', 'pipe', 'pipe']`) and one `RuntimeStateFence` (same
     pattern as `AcpRuntime`).
   - **CLI arguments**:
     ```text
     --input-format stream-json
     --output-format stream-json
     --json-schema <JSON.stringify(outputSchema)>
     --dangerously-skip-permissions
     [--add-dir <options.skillAddDir>]
     --log-file <options.nativeLogPath>
     [--conversation <sessionId>]
     [--model <config.model>]
     [--effort <config.effort>]
     ...config.extra_args
     ```
     Environment is merged via `withEnvironmentOverrides(process.env, config.extra_env)`;
     `cwd` is `context.cwd`.
   - **Startup (`start()`)**:
     - Idempotent with in-flight `startTask` coalescing and fence/stop guards.
     - Publishes `status: 'starting'`, ensures log directory exists, spawns the
       child, wires stdout `StringDecoder` + `LineBuffer`, bounded stderr tail
       (last 4 KiB for diagnostic error context when no `result` JSON envelope
       arrives), and child `onExit`/`onError`.
     - If `prior !== null`, publishes `{ kind: 'session', sessionId: prior }`
       durably before `status: 'ready'`. Checks the child did not already exit
       before or during `ready` publication, then returns
       `{ continuity: prior === null ? 'fresh' : 'resumed' }`.
     - **Known native protocol limit (aligned with Claude Code `stream-json`)**:
       `agy --input-format stream-json --output-format stream-json` emits no
       positive pre-stdin readiness signal for either fresh or valid
       `--conversation` resumes. If `--conversation <missing>` exits during
       `start()`, `start()` rejects with any already-received native `ERROR`
       (or stderr/exit code); if the child exits asynchronously after `start()`
       returns, the runtime immediately fails pending turns and degrades without
       ever silently starting a fresh session.
     - **Rollback ownership**: if `start()` fails and `supervised.stop()` fails
       to prove process-group termination, `this.child` is retained and
       `AggregateError` is thrown so Core's subsequent `runtime.stop()` can
       retry termination or report `RuntimeTerminationUnproven`.
     - Fresh sessions publish `sessionId` lazily when the first non-empty
       `conversation_id` arrives on `init` or `result` (matching `agy`'s live
       behavior where stdin must receive the first prompt before `init` emits).
   - **Submission (`submit(input)`)**:
     - Returns `{ status: 'stopped' }` when stopped/fenced, or
       `{ status: 'failed', error }` when not ready / stdin unavailable.
     - Appends a `PendingTurn` to FIFO queue `this.pending` and writes
       `encodeUserMessage(input.text)` synchronously on the same call stack.
     - Resolves `admission` to `{ status: 'submitted', submission: { settled } }`
       on write callback success (or earlier if a matching `result` already
       arrived).
     - On write error before admission, resolves `admission` to
       `{ status: 'ambiguous', error }` and settles `{ kind: 'failed', error }`.
   - **Ordered terminal & session-publication chain**:
     - When `init` or `result` carries a non-empty `conversation_id`:
       - If `this.sessionId === null`, sets `this.sessionId = id` and starts
         `this.sessionPublish = this.fence.publish(() => state.publish({ kind: 'session', sessionId: id }))`.
       - If `this.sessionId !== null && this.sessionId !== id`, records a
         session-mismatch error for that turn instead of overwriting the bound
         session.
     - When a `result` line arrives on stdout while `this.ready`:
       - Synchronously claims `this.pending.shift()` into `this.draining` before
         queuing onto `this.terminalChain` so FIFO ownership is bound when the
         native terminal arrives and `convergePending()`/`transportLost()` can
         still settle draining turns if teardown or exit intervenes before
         `sessionPublish` finishes.
       - `handleResult` awaits `this.sessionPublish` (re-checking `this.ready`,
         `this.stopped`, `this.fence.isFenced`, and `turn.finished`) before
         emitting `turn.result`/`turn.ended` and settling the claimed turn,
         guaranteeing Core durably records `sessionId` before workflow closeout
         can revoke the state lease.
   - **Child exit handling**:
     - Aligned with Claude Code, Codex, and Antigravity ACP: on
       `supervised.onExit`, immediately invokes `transportLost`, failing pending
       and draining turns, emitting `turn.ended` (`interrupted`), terminating
       the process group, and publishing `degraded` without waiting for stdout
       EOF (so a detached grandchild holding an inherited stdout descriptor can
       never hang workflow completion).
   - **Interrupt (`interrupt()`)**:
     - Returns `{ status: 'idle' }` when idle/stopped/not ready.
     - Rejects loudly when a turn is active: Dreamux Core never calls
       `interrupt()` on TeamMates or Workflow steps (only on Dispatchers and
       TeamLeaders), and `agy --input-format stream-json` has no protocol-level
       interrupt (`control_request` exits 2).
   - **Stop (`stop()`)**:
     - Synchronously sets `this.stopped = true`, `this.ready = false`, converges
       all `this.pending` and `this.draining` turns (`ambiguous` if unadmitted,
       `{ kind: 'stopped' }` settlement), emits `turn.ended` (`interrupted`,
       `reason: null`) if `wasReady`.
     - If `this.fence.isFenced`: awaits `this.fence.terminated()`, and if the
       fatal teardown rejected while `this.child` is still retained, retries
       `this.child.stop()` (aligned with Claude Code `stopAfterFatalTeardown`),
       clearing `this.child` only once termination succeeds.
     - Otherwise ends `stdin`, publishes `stopping`, stops `SupervisedChild`,
       awaits `startTask` (stopping any newer child created before join), clears
       `this.child`, and publishes `stopped`.
   - **Live & cold activities**:
     - No synthetic `NativeActivity.id` is allocated for `step_update` tool
       calls, `token.usage`, or `turn.interrupted` because `agy`'s `stream-json`
       wire schema does not provide native tool-call or turn IDs.
     - Cold reads continue using existing `readAntigravityRecentActivity` over
       `~/.gemini/antigravity-cli/brain/<conversation_id>/.system_generated/logs/transcript_full.jsonl`
       once `sessionId` is published.

## Implementation Boundary and Non-Goals

- **In scope**:
  - `packages/agent-runtime/antigravity/src/provider.ts`
  - `packages/agent-runtime/antigravity/src/native-customizations.ts`
  - `packages/agent-runtime/antigravity/src/stream-json/protocol.ts`
  - `packages/agent-runtime/antigravity/src/stream-json/runtime.ts`
  - `packages/agent-runtime/antigravity/tests/provider.test.ts`
  - `packages/agent-runtime/antigravity/tests/native-customizations.test.ts`
  - `packages/agent-runtime/antigravity/tests/stream-json-runtime.test.ts` (unit + fake-child integration)
  - `packages/agent-runtime/antigravity/README.md`
  - Rush change file for `@excitedjs/agent-runtime-antigravity` (`minor`, plain note; 0.x package, non-breaking)
  - Knowledge updates: `.agents/product/README.md`, `.agents/product/dynamic-workflow-usage.md`, `.agents/domains/provider-runtime.md`
- **Out of scope**:
  - `packages/dreamux/**`, `packages/dreamux-types/**`, `packages/dreamux-utils/**`
  - `packages/agent-runtime/antigravity/src/config.ts`, `acp/**`, `tmux/**`, `transcript/**`
  - New user-facing config keys or maintenance config references.

## Compatibility and Upgrade Impact

- Fully backward-compatible: `AntigravityConfig` and all persisted state shapes
  are unchanged. Existing configs with `transport: "tmux"` or `"acp"` gain
  `outputSchema` support automatically with zero migration.
- Rush change file: type `minor` on `@excitedjs/agent-runtime-antigravity`
  (0.x package), plain note (not `BREAKING:`).

## Verification Plan

1. **Deterministic unit & fake-child tests** (`packages/agent-runtime/antigravity/tests/`):
   - `provider.test.ts`: accepts `outputSchema` with `type: 'object'` for both
     `tmux` and `acp` configs; rejects missing `type` and non-`object` `type`
     (`string`, `array`, `null`) with `UnsupportedAgentRuntimeFeatureError('outputSchema')`;
     still rejects `systemPrompt.replace`-only.
   - `native-customizations.test.ts`: materializes `.agents/mcp_config.json` and
     `.agents/rules/dreamux.md` when `outputSchema` is set even when
     `transport === 'acp'`.
   - `stream-json-runtime.test.ts` (pure protocol + real spawned fake Node CLI
     peer):
     - exact CLI args forwarding (`--input-format`, `--output-format`,
       `--json-schema`, `--dangerously-skip-permissions`, `--add-dir`,
       `--log-file`, `--conversation`, `--model`, `--effort`, `extra_args`,
       `extra_env`, `cwd`);
     - fresh start -> lazy `sessionId` publication from `init` completed BEFORE
       `turn.result` and `settled`;
     - `SUCCESS` with `structured_output` returns serialized JSON, ignoring
       differing free-form `response`;
     - multi-turn sequential and pipelined submissions settle in FIFO order;
     - `SUCCESS` without `structured_output` fails loudly;
     - mid-turn `ERROR` `result` surfaces the native error in `turn.result` and
       settlement;
     - unexpected child exit fails pending/draining turns immediately (never
       emitting a late `turn.result(completed)` after `transportLost`), closes
       host stdout/stderr descriptors even if a detached grandchild inherited
       them, and degrades;
     - exact `--conversation` resume + mismatch rejection;
     - `INTERRUPTED` / `CANCELED` without `turn.result`;
     - `interrupt()` returns `idle` when idle and rejects loudly when active;
     - `stop()` during idle, during active turn, during startup rollback, and
       `RuntimeStateFence` lease revocation / persistence failure (including
       emitting `turn.ended(interrupted)` and retrying retained child cleanup
       after transient teardown failure).
2. **Repository gates**:
   - `node common/scripts/install-run-rush.js build`
   - `node common/scripts/install-run-rush.js lint`
   - `node common/scripts/install-run-rush.js test`
   - `node common/scripts/install-run-rush.js typecheck:tests`
   - `node .agents/scripts/check.mjs`
   - `git diff --check`
3. **Known verification limits** (to record explicitly in `verification.md`):
   - Live real-model `agy --input-format stream-json --json-schema` execution
     and cross-mode resume (`stream-json` -> `acp`/`tmux`) are blocked in this
     host's current account/location environment by Antigravity's native
     eligibility check. Only CLI flag parsing, non-object schema rejection,
     `--conversation` missing-id error envelope, and lazy-init open-stdin
     behavior were live-probed against installed `agy 1.5.20`.

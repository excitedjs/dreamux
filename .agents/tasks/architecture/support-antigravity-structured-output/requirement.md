# Requirement

## Initial request

- The operator asked whether Antigravity supports Structured Output and whether
  Dreamux can support it in `@excitedjs/agent-runtime-antigravity`, noting that
  like Claude Code and Codex, Dynamic Workflow launches a runtime generation
  with `outputSchema` for that workflow step and closes it when the workflow
  finishes.
- On 2026-12-01, the operator confirmed Option B on an interactive card
  ("按方案 B 立项开发"): support `outputSchema` internally via native `agy`
  `stream-json` when `context.outputSchema` is provided, without adding a new
  user-visible `transport` configuration value.

## Current alignment

- Status: Confirmed and approved on 2026-12-01 (with review rulings applied on
  2026-12-01).
- Confirmed current behavior and evidence:
  - `@excitedjs/agent-runtime-antigravity` (`packages/agent-runtime/antigravity/src/provider.ts`)
    currently rejects every `context.outputSchema !== undefined` with
    `UnsupportedAgentRuntimeFeatureError('outputSchema', ...)`.
  - Dreamux Core (`packages/dreamux/src/service/agent/service-types.ts`,
    `packages/dreamux/src/service/workflow-service/run.ts`) binds `outputSchema`
    only in memory for a runtime generation (currently Dynamic Workflow locked
    TeamMates created with `schema`) and never persists `outputSchema` to
    identity. When the workflow finishes, `finalize()` closes the TeamMate; any
    later reopen runs without `outputSchema` on the user's configured transport
    (`tmux` or `acp`).
  - Installed `agy 1.5.20` and public Antigravity CLI docs (`headless.md`,
    `reference.md`, `agy --help`, `agy acp --help`) confirm:
    - Neither `agy acp` (ACP v1) nor the interactive TUI (`tmux`) exposes
      `--json-schema` / structured output.
    - Headless resident mode
      `agy --input-format stream-json --output-format stream-json --json-schema <schema>`
      natively enforces structured output and emits `init`, `step_update`, and
      per-turn `result` NDJSON events with `structured_output`, `response`,
      `status`, `error`, `finished_reason`, and `conversation_id`.
    - Direct probes against `agy 1.5.20` confirmed:
      - `--json-schema` rejects missing root `type` and non-`object` root types
        at startup with exit code `1` (`schema root must specify "type": "object"`,
        `schema root "type" must be "object", got string|array`).
      - Combined flags `--input-format stream-json --output-format stream-json
        --json-schema <json> --dangerously-skip-permissions --add-dir <dir>
        --log-file <path> --model <model> --effort <effort>` parse cleanly and
        create the log file.
      - `--conversation <missing-id>` fails loudly with an `ERROR` `result`
        envelope and exit code `1`.
      - With stdin open and idle, `agy` waits for the first `user` message line
        before initializing the conversation and emitting `init` (lazy
        conversation creation, matching `tmux` mode).
      - In this host's current account/location environment, `agy -p` and
        `agy --input-format stream-json` fail with `Eligibility check failed:
        Your current account is not eligible for Antigravity, because it is not
        currently available in your location.` while `agy acp` succeeds under
        the same environment.
- Desired outcome:
  - Agents configured with `npm:@excitedjs/agent-runtime-antigravity` (whether
    `transport` is `tmux` or `acp`) can run sessions that request a neutral
    `outputSchema` (such as Dynamic Workflow steps with `schema`) using
    Antigravity's native `--json-schema` enforcement over resident `stream-json`.
- Desired behavior:
  - When `context.outputSchema === undefined`, runtime selection is unchanged
    (`tmux` or `acp` per `config.transport`).
  - When `context.outputSchema !== undefined`, `createRuntime` validates that
    the root schema specifies `"type": "object"` (failing loudly with
    `UnsupportedAgentRuntimeFeatureError('outputSchema', ...)` otherwise) and
    returns a resident `stream-json` runtime bound to that schema for its
    lifetime.
  - Core-supplied `systemPrompt.append`, `skillSources`, and `mcpServers` are
    injected additively via the existing provider-cache `.agents/` directory and
    `--add-dir` (same mechanism as `tmux`). `systemPrompt.replace`-only still
    fails with `UnsupportedAgentRuntimeFeatureError('systemPrompt.replace')`.
  - Successful turns return `JSON.stringify(result.structured_output)` as
    `resultText`; a `SUCCESS` result lacking `structured_output` fails loudly
    without falling back to free-form `response` text.
  - Native `conversation_id` from `init`/`result` is published to Core's state
    sink before terminal settlement completes (and verified against pinned
    `sessionId` on exact `--conversation` resume), so cold `readRecentActivity`
    and subsequent non-schema reopens work against the same native session.
- Scope:
  - `@excitedjs/agent-runtime-antigravity` implementation and deterministic
    tests.
  - Package README, Rush change file (0.x `minor` plain note, non-breaking),
    and `.agents/` product/domain docs reflecting Antigravity structured output
    support.
- Non-goals:
  - Adding a user-visible `transport: "stream-json"` config option or changing
    `AntigravityConfig` / `agents[].config` schema.
  - Any changes to Dreamux Core (`packages/dreamux`), `dreamux-types`, or
    maintenance config references.
  - Prompt-only JSON emulation, schema rewriting/compilation beyond validating
    root `"type": "object"`, or falling back to free-form text when
    `structured_output` is absent.
  - Fabricating synthetic `NativeActivity.id` values for `step_update` tool
    calls, `token.usage`, or `turn.interrupted`.
- Constraints and invariants:
  - Preserve one-way package dependency boundaries (no Core imports in
    `@excitedjs/agent-runtime-antigravity`, no Antigravity special cases in
    Core).
  - Preserve no-sync-IO lint rules, `SupervisedChild` process-tree cleanup, and
    `RuntimeStateFence` lease revocation safety.
  - No mechanism without a named failure scenario; keep entropy minimal.

## Acceptance criteria

1. `createRuntime` with `context.outputSchema` whose root `"type"` is `"object"`
   succeeds for both `transport: "tmux"` and `transport: "acp"` configs without
   requiring any new config field.
2. `createRuntime` with `context.outputSchema` whose root `"type"` is missing or
   not `"object"` throws `UnsupportedAgentRuntimeFeatureError` with
   `feature === 'outputSchema'` before launching any process.
3. `prepareNativeCustomizations` materializes `.agents/skills`,
   `.agents/mcp_config.json`, and `.agents/rules/dreamux.md` when
   `context.outputSchema !== undefined` regardless of whether `config.transport`
   is `tmux` or `acp`.
4. The `stream-json` runtime launches `agy` with `--input-format stream-json`,
   `--output-format stream-json`, `--json-schema <JSON>`,
   `--dangerously-skip-permissions`, `--log-file`, optional `--add-dir`,
   optional `--conversation`, optional `--model`, optional `--effort`, and
   `extra_args`, under `extra_env` and `cwd`.
5. On a `SUCCESS` `result` event carrying `structured_output`, the runtime
   publishes any newly observed `conversation_id` durably before emitting
   `turn.result` (`status: 'completed'`, `resultText: JSON.stringify(structured_output)`),
   `turn.ended` (`status: 'completed'`), and settling the matching submission.
6. On a `SUCCESS` `result` event missing `structured_output`, or a
   `conversation_id` mismatch against a bound session, or an `ERROR` / non-
   `SUCCESS` terminal status, the runtime fails the turn loudly with a `failed`
   `turn.result` and `turn.ended`. If the child exits unexpectedly, the runtime
   fails pending turns and transitions to `degraded` immediately without waiting
   for stdout EOF (matching Claude Code, Codex, and Antigravity ACP).
7. On `INTERRUPTED` / `CANCELED` (or `finished_reason: 'interrupted'`), the
   runtime emits `turn.ended` (`status: 'interrupted'`) with no `turn.result`
   and settles the submission as `stopped`.
8. `stop()` fences new submissions synchronously, converges all pending
   admissions/settlements cleanly, terminates the supervised child, and
   transitions status through `stopping` to `stopped`; `RuntimeStateFence`
   revocation terminates the child and prevents stale results.
9. `interrupt()` returns `idle` when idle and fails loudly when a turn is
   active (workflow steps have no Core `interrupt` entry point; workflow stop
   uses `stop()`).
10. Full Rush gates (`build`, `lint`, `test`, `typecheck:tests`) and
    `node .agents/scripts/check.mjs` pass.

## Decisions and unknowns

- Confirmed operator decisions:
  - 2026-12-01 (initial framing): Operator observed that Claude Code and Codex
    launch a process with `json-schema` for the workflow and close it on
    workflow completion, aligning with Option B.
  - 2026-12-01 (confirmation card): Operator selected "按方案 B 立项开发" to
    support `outputSchema` internally via `stream-json` without adding a new
    config transport option.
- Assumptions:
  - Live `agy` `stream-json` wire format matches the documented Antigravity CLI
    headless contract (`headless.md`) and the error/startup envelopes observed
    in `agy 1.5.20` probes.
- Blocking unknowns: None.
- Non-blocking known limitations:
  - In this host's current account/location environment, `agy` headless/print
    mode fails native eligibility checks while `agy acp` succeeds, so live
    real-model `stream-json` generation and real cross-mode resume
    (`stream-json` -> `acp`/`tmux`) cannot be verified with a live model call on
    this host and are explicitly recorded as coverage limits in
    `verification.md`.

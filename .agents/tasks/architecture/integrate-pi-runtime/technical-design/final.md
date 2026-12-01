# Technical Solution: `@excitedjs/agent-runtime-pi`

## 1. Summary and Architecture Fit

Add one standalone external Agent Runtime provider package
`@excitedjs/agent-runtime-pi` under `packages/agent-runtime/pi/` that drives an
operator-installed Pi coding agent CLI (`@earendil-works/pi-coding-agent >=
1.1.0`) over its long-lived JSONL RPC subprocess interface (`pi --mode rpc`).

- **Core neutrality**: `@excitedjs/dreamux`, `@excitedjs/dreamux-types`, and
  `@excitedjs/dreamux-utils` source code remain untouched. Dreamux loads the
  provider via its existing `npm:@excitedjs/agent-runtime-pi` loader through
  the package-root default `AgentRuntimeProviderFactory<PiConfig>` export.
- **Minimal dependencies**: Runtime dependencies are strictly
  `@excitedjs/dreamux-types` (`workspace:*`) and `@excitedjs/dreamux-utils`
  (`workspace:*`). No Pi SDK or third-party runtime dependencies are pulled in.
- **Entropy discipline**: Every module owns one concrete responsibility, reuses
  `@excitedjs/dreamux-utils` primitives (`SupervisedChild`, `RuntimeStateFence`,
  `openActivityFile`, `ActivityError`, `RuleViolation`,
  `unsupportedFeatureError`, config readers), writes zero temporary files or
  secrets to disk, and avoids invented retry/queue/wrapper layers.

## 2. Owning Components

All new implementation code lives in `packages/agent-runtime/pi/src/`:

| File | Responsibility |
| --- | --- |
| `index.ts` | Package-root default `AgentRuntimeProviderFactory<PiConfig>` plus named factory and config exports. |
| `config.ts` | `PiConfig` (`bin`, `model`, `effort`, `extra_args`, `extra_env`), `DEFAULT_PI_BIN = 'pi'`, `defaultPiConfig()`, `readPiConfig()` (also exported at `./config`). |
| `version.ts` | `MIN_PI_VERSION = '1.1.0'` and semver parser/comparator for `pi --version` output. |
| `paths.ts` | Spawn env merge, `resolvePiAgentDir(env)` (also backing `operatorStateRoot`), Pi's exact `encodePiCwd(cwd)` (`--${resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`), `resolvePiSessionsDir(cwd, env, extraArgs)` (`--session-dir` > `PI_CODING_AGENT_SESSION_DIR` > `--agent-dir` > `PI_CODING_AGENT_DIR` > `~/.pi/agent`), and single shared async `findPiSessionFile(sessionId, cwd, env, extraArgs)` used by both exact resume and `readRecentActivity`. |
| `mcp-extension.ts` | Static ~20-line Pi extension compiled to `dist/mcp-extension.js`. Reads `process.env.DREAMUX_PI_MCP_SERVERS` JSON and calls `pi.registerMcpServer(name, { command, args, env, exposure: 'direct' })` for each Core-supplied MCP server. Zero secrets or temp files written to disk. |
| `args.ts` | Builds `pi --mode rpc` argv: optional `--session <exactFilePath>` on resume, `-e <dist/mcp-extension.js>` when `mcpServers.length > 0`, repeatable `--skill <path>` (deduped), `--append-system-prompt <xmlWrappedFragments>`, `--model <model>`, `--thinking <effort>`, and trailing `...extra_args`. |
| `diagnostic.ts` | `binChecks` (`pi --version`) and `runDiagnostic` enforcing `>= 1.1.0`. |
| `activity-live.ts` | Stateless/bounded mapping from Pi RPC session events (`message_update`, `message_end`, `tool_execution_start`, `tool_execution_end`, `compaction_end`, `session_info_changed`, `agent_settled`) to neutral `RuntimeActivity` and `session.title.changed`, including Pi built-in tool classification (`read`, `ls`, `find`, `grep`, `edit`, `write`, `bash`, `powershell`) and cumulative session `token.usage` tracking seeded from `get_session_stats` on startup. |
| `rpc.ts` | Strict LF-only UTF-8 JSONL framing over child stdin/stdout (`StringDecoder`, never Node `readline`), request-ID correlation (`get_state`, `get_session_stats`, `prompt`, `abort`), immediate cancellation of unattended `extension_ui_request` dialogs (`select`, `confirm`, `input`, `editor`), active-run submission binding, `turn.result` emission ahead of settlement, and clean teardown/failure convergence. |
| `runtime.ts` | `PiRuntime implements AgentRuntime`: manages `SupervisedChild`, `RuntimeStateFence`, `start()` (exact resume check + spawn + `get_state`/`get_session_stats` handshake + durable `session` and `ready` publish), `submit()` (pending-admission tracking), `interrupt()`, `stop()` (synchronous input fence, stdin EOF orderly shutdown before awaiting pending work, full admission convergence), and unexpected-exit handling (`degraded` + `turn.ended` `interrupted` + clean settlement). |
| `activity-reader.ts` | Cold `readRecentActivity` using `findPiSessionFile` + `@excitedjs/dreamux-utils` `openActivityFile` / `activityQueryFingerprint` / `ActivityError`. Reads Pi v3 JSONL (active or closed), verifies session header `id`, walks the active leaf branch (`id`/`parentId`), projects `assistant_message` and `tool` records, enforces byte/record/time read bounds, and provides stable opaque cursor pagination plus `transcriptPath`. |
| `provider.ts` | `createPiAgentRuntimeProvider()`: wires `config`, `onboard`, `diagnostic`, `operatorStateRoot`, `readRecentActivity`, and `createRuntime`. |

## 3. Key Protocol and Lifecycle Semantics

### 3.1 Session Creation and Exact Resume

- **Fresh (`identity.sessionId === null`)**: Launches `pi --mode rpc` without
  `--session`, sends `get_state` over stdin, validates non-empty `sessionId`,
  and durably publishes `{ kind: 'session', sessionId }` and
  `{ kind: 'status', status: 'ready' }` before `start()` resolves
  `{ continuity: 'fresh' }`.
- **Resume (`identity.sessionId !== null`)**: Before spawning, resolves the
  exact session file via `findPiSessionFile()`. If missing, publishes
  `degraded` and rejects loudly — never spawning without `--session` and never
  passing a bare ID to `--session` (which in Pi 1.7.0 `main.js:354-361` falls
  back to global search and blocks stdin on an interactive fork prompt). After
  spawning with `--session <exactPath>`, sends `get_state` and verifies
  `state.sessionId === identity.sessionId`, failing loud on mismatch.

### 3.2 Prompt Submission, Steering/Follow-up, and Settlement

- Every submission sends one atomic RPC command:
  ```json
  {
    "id": "dreamux-pi-<n>",
    "type": "prompt",
    "message": "<text>",
    "streamingBehavior": "steer" | "followUp"
  }
  ```
  - `trigger === undefined || trigger === 'user'` -> `"steer"` (starts a run if
    idle; steers after current tool calls if busy).
  - `trigger === 'scheduled' | 'completion' | 'agent-task' | 'system'` ->
    `"followUp"` (starts a run if idle; waits for the active run's tools/steers
    before delivering if busy).
- **Admission**:
  - Pre-write fence/stopped check -> `{ status: 'stopped' }` or
    `{ status: 'failed', error }`.
  - RPC response `success: false` -> proven pre-admission failure
    `{ status: 'failed', error }`.
  - RPC response `success: true, data.disposition === 'handled'` ->
    `{ status: 'appended' }` (extension consumed input; no run started).
  - RPC response `success: true, data.disposition === 'started' | 'queued'` ->
    admitted `{ status: 'submitted', submission }`, bound to the active run
    group.
  - Transport failure / child exit after write before response ->
    `{ status: 'ambiguous', error }`.
- **Settlement at `agent_settled`**:
  - Closes any open `assistant.reasoning` blocks first.
  - Emits `token.usage` (cumulative `input + cacheRead + cacheWrite`, `output`,
    and `context: { usedTokens, windowTokens }`) when assistant usage was
    observed.
  - If `event.aborted === true`: emits `turn.interrupted` and `turn.ended`
    (`interrupted`, `reason: 'aborted'`), emits no `turn.result`, and settles
    bound submissions with `{ kind: 'stopped' }`.
  - Else if the run's terminal assistant message has `stopReason === 'error'`
    (or an unhandled retry failure occurred): builds one immutable failed
    `RuntimeCompletion`, emits `turn.result` once, emits `turn.ended`
    (`failed`), and settles bound submissions with `{ kind: 'completion',
    completion }`.
  - Else: builds one immutable completed `RuntimeCompletion` with the final
    assistant text (or `null`), emits `turn.result` once, emits `turn.ended`
    (`completed`, `reason: null`), and settles bound submissions with the exact
    same `completion` object.
  - Runs with zero host submissions still emit `turn.result` and live activity
    cleanly.

### 3.3 Interruption, Stop, and Unattended Safety

- `interrupt()`: returns `{ status: 'idle' }` when not running or no active
  run is open; otherwise sends RPC `abort`, awaits its response, and returns
  `{ status: 'interrupted' }` while keeping the child process and session alive.
- `stop()`: sets `stopped = true` synchronously, initiates teardown before
  awaiting `startTask` or `pendingAdmissions`, closes child stdin for Pi's
  orderly shutdown, lets `SupervisedChild` escalate SIGTERM -> SIGKILL if
  needed, fails/settles in-flight work cleanly, emits `turn.ended`
  (`interrupted`) if a live session was torn down, awaits all pending
  admissions, and publishes `{ kind: 'status', status: 'stopped' }`.
- Unattended extension UI safety: any `extension_ui_request` with dialog method
  `select`, `confirm`, `input`, or `editor` immediately receives
  `{"type":"extension_ui_response","id":...,"cancelled":true}` on stdin.
- `disabledFeatures`: Pi's default toolset (`read`, `bash`, `edit`, `write`,
  `grep`, `find`, `ls`) has no `AskUserQuestion` or native cron tool, so
  `userInterrupt` and `cron` are cleanly ignored per the neutral seam.

### 3.4 System Prompt, Skills, and MCP

- **System prompt**: Append-native (same as `claude-code`). Uses
  `context.systemPrompt.append`, wrapping each non-empty fragment in an
  XML-escaped `<system-reminder>` block passed via `--append-system-prompt`.
  Ignores `systemPrompt.replace` so Pi retains its native base prompt and never
  receives Codex's `"You are Codex..."` replacement text.
- **Skills**: Passes each deduplicated `context.skillSources[].path` via
  `--skill <path>`, preserving Pi's ambient user/project skill discovery
  without touching the workspace.
- **MCP**: When `context.mcpServers.length > 0`, passes `-e <dist/mcp-extension.js>`
  and `DREAMUX_PI_MCP_SERVERS=<json>` in child env. Registers each Core server
  with `exposure: 'direct'` so Dreamux MCP tools are immediately callable by
  the model alongside user-configured `mcp.json` servers.

## 4. Implementation Boundary and Non-Goals

### In scope
- New package `packages/agent-runtime/pi/` (`package.json`, `tsconfig.json`,
  `tsconfig.tests.json`, `eslint.config.mjs`, `vitest.config.ts`, `README.md`,
  `LICENSE`, `src/**`, `tests/**`).
- `rush.json` entry for `@excitedjs/agent-runtime-pi` (`shouldPublish: true`)
  plus updated Rush pnpm lockfile (`rush update`).
- Maintenance & repo docs noting `npm:@excitedjs/agent-runtime-pi`:
  - `packages/dreamux/skills/dispatcher/dreamux-maintenance/references/config-envelope.md`
  - `docs/configuration.md`
  - `.agents/domains/current-architecture.md` and
    `.agents/domains/provider-runtime.md` (knowledge closeout)
- Rush change file under `common/changes/` (`minor` for the new 0.x package and
  `patch` if `@excitedjs/dreamux` maintenance doc changes).

### Out of scope
- Any edits to `packages/dreamux/src/**`, `packages/dreamux-types/**`,
  `packages/dreamux-utils/**`, or other runtime/channel packages.
- Promoting Pi to `builtin:pi` or adding `@excitedjs/agent-runtime-pi` to
  `@excitedjs/dreamux`'s dependencies.
- In-process Pi SDK integration or Pi auth/login flows.

## 5. Verification Plan and Known Limitations

### Local gates (required)
- `node common/scripts/install-run-rush.js update`
- `node common/scripts/install-run-rush.js build`
- `node common/scripts/install-run-rush.js lint`
- `node common/scripts/install-run-rush.js test`
- `node common/scripts/install-run-rush.js typecheck:tests`
- `node .agents/scripts/check.mjs` and `git diff --check`

### Test coverage (`packages/agent-runtime/pi/tests/`)
- `config-and-args.test.ts`: config defaults, validation (`RuleViolation`),
  unknown-key tolerance, CLI argv generation.
- `paths-and-version.test.ts`: agent dir, `encodePiCwd` (POSIX + Windows),
  session dir precedence, `findPiSessionFile`, and `MIN_PI_VERSION` semver
  checks.
- `mcp-extension.test.ts`: `DREAMUX_PI_MCP_SERVERS` registration with
  `exposure: 'direct'` and empty-env no-op.
- `rpc-and-runtime.test.ts`: full `PiRuntime` lifecycle against a fake Node
  JSONL RPC child process covering fresh start, exact resume, missing/mismatched
  resume failure, `steer` vs `followUp` triggers, folded completion identity
  and `turn.result` ordering, pre-admission failure vs ambiguous crash,
  extension `handled` -> `appended`, unattended dialog cancellation, all live
  `RuntimeActivity` kinds, native error turn, unprompted turn, `interrupt()`
  (idle and active), `stop()` fencing/convergence/race with `start()`, lease
  revocation, and `outputSchema` rejection.
- `activity-reader.test.ts`: cold `readRecentActivity` on linear, branched,
  and actively growing Pi v3 JSONL transcripts, pagination cursors,
  `includeTools`, truncation bounds, and neutral `AgentActivityError` reasons.
- `import-boundary.test.ts`: static check forbidding `@excitedjs/dreamux`
  imports or relative escapes outside the package.

### Known limitations
- **No live `pi` CLI / LLM E2E on this host**: `pi`
  (`@earendil-works/pi-coding-agent`) is not installed in this environment, so
  end-to-end tests execute against a fake RPC child process built from Pi
  1.7.0's verified compiled runtime source. Real `pi` binary execution and live
  LLM/MCP round-trips remain unverified here and will be recorded explicitly in
  `verification.md`.
- **Fresh session stopped before first prompt**: Pi flushes a new `.jsonl`
  session file only on the first user/assistant message (`_hasConversation()`),
  so resuming a session that never received any prompt fails loud as missing
  session rather than silently creating a fresh session.
- **Structured output (`outputSchema`)**: Supported via Pi's official
  terminating-tool extension pattern (`dreamux_structured_output` with
  `constrainedSampling: { type: "json_schema", strict: "prefer" }` and
  `terminate: true`), validated by Pi's `@earendil-works/pi-schema`. Because Pi
  has no message-level `--json-schema` flag, turns where the model exits with
  plain text instead of invoking `dreamux_structured_output` fail loudly.

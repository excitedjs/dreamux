# Requirement

## Initial request

- Operator request (2026-12-01):
  > 给 dreamux 接入一下 pi agent 吧。

## Current alignment

- Status: Clarified and converged on 2026-12-01 through operator interactive-card
  rulings (items 1 and 2); ready for solution confirmation and development
  authorization.
- Confirmed current behavior and evidence:
  - Dreamux loads external `npm:` Agent Runtime providers through
    `packages/dreamux/src/agent-runtime/external-provider.ts`, invoking the
    package-root default `AgentRuntimeProviderFactory` export. Core stays
    strictly behind `@excitedjs/dreamux-types` (`AgentRuntimeProvider`,
    `AgentRuntime`, `RuntimeActivity`, `AgentActivityRecord`).
  - Existing providers (`codex`, `claude-code`, `antigravity`) align their base
    `agents[].config` schema to `bin`, `model`, `effort`, `extra_args`, and
    `extra_env` (PR #498).
  - On npm, `@mariozechner/pi-coding-agent` (0.73.1) is deprecated in favor of
    `@earendil-works/pi-coding-agent` (latest `1.7.0`, binary `pi`).
  - Direct inspection of `@earendil-works/pi-coding-agent@1.7.0` compiled
    runtime source confirms:
    - `pi --mode rpc` runs a long-lived JSONL stdio protocol (LF-delimited,
      not Node `readline`) with correlated commands (`get_state`,
      `get_session_stats`, `prompt` with `streamingBehavior: "steer" |
      "followUp"` returning `disposition: "started" | "queued" | "handled"`,
      `abort`), session events (`agent_start`, `turn_start`, `message_start`,
      `message_update`, `message_end`, `tool_execution_start`,
      `tool_execution_end`, `compaction_end`, `session_info_changed`,
      `agent_end`, `agent_settled` with `aborted: boolean`), and extension UI
      requests (`extension_ui_request` / `extension_ui_response`).
    - Built-in MCP (`builtin:mcp`), `pi.registerMcpServer(name, config)`, and
      RPC `prompt` `disposition` were added in Pi `0.99.0`;
      `agent_settled.aborted` was added in Pi `1.1.0`.
    - Native CLI flags support `--model`, `--thinking`, repeatable `--skill`,
      repeatable `--append-system-prompt`, `--session <path>`, and `-e <path>`.
    - Persistent sessions are stored as v3 JSONL trees under
      `<agentDir>/sessions/--<encoded-cwd>--/<timestamp>_<sessionId>.jsonl`
      (overridable by `--session-dir` or `PI_CODING_AGENT_SESSION_DIR`; default
      `<agentDir>` is `PI_CODING_AGENT_DIR` or `~/.pi/agent`). New session
      files flush on the first user/assistant message.
    - Passing a session ID to `--session` can fall back to cross-project
      discovery and prompt on stdin (`promptConfirm`), whereas passing an
      already-validated exact session file path opens that file directly.
    - Pi has no native CLI/RPC structured-output (`outputSchema`) option.
- Desired outcome: Ship an external Dreamux Agent Runtime provider package
  `@excitedjs/agent-runtime-pi` (`packages/agent-runtime/pi/`) that drives an
  operator-installed `pi` CLI via `pi --mode rpc` and satisfies the full
  neutral `AgentRuntimeProvider` contract with zero Core changes.
- Desired behavior:
  - Config (`agents[].config` for `npm:@excitedjs/agent-runtime-pi`): `bin`
    (default `'pi'`), `model` (`string | null`), `effort` (`string | null`,
    mapped to `--thinking`), `extra_args` (`string[]`), `extra_env`
    (`Record<string, string>`). Invalid types/empty strings fail loud with
    `RuleViolation`; unknown fields are tolerated.
  - Additive runtime customization without mutating the workspace or user
    `~/.pi/agent/` files:
    - Core `mcpServers` are injected session-scoped with `exposure: "direct"`
      via a static package-shipped extension loaded with `-e`, reading server
      descriptors from child env (no lease tokens written to disk).
    - Core `skillSources` are passed via repeatable `--skill <path>`.
    - Core `systemPrompt.append` fragments are wrapped in XML-escaped
      `<system-reminder>` blocks and passed via `--append-system-prompt` (Pi
      is append-native and preserves its own base prompt).
  - Exact session lifecycle:
    - Fresh start launches `pi --mode rpc`, queries `get_state`, durably
      publishes `{ kind: 'session', sessionId }` and `{ kind: 'status', status:
      'ready' }`, and returns `{ continuity: 'fresh' }`.
    - Resume (`identity.sessionId !== null`) resolves the exact existing
      session file in the configured session directory before spawning, passes
      `--session <exactPath>`, verifies `get_state.sessionId ===
      identity.sessionId`, and fails loud if missing or mismatched (never
      silently creating a fresh session or triggering interactive fork prompts).
  - Submission admission, concurrency, and settlement:
    - Uses `prompt` with `streamingBehavior: "steer"` for `user` or omitted
      trigger, and `streamingBehavior: "followUp"` for non-user news triggers
      (`scheduled`, `completion`, `agent-task`, `system`).
    - Pre-admission rejections (`success: false`) return `{ status: 'failed' }`;
      transport loss after write before response returns `{ status:
      'ambiguous' }`; `disposition: "handled"` returns `{ status: 'appended' }`.
    - At `agent_settled`, emits `turn.result` once (for completed or failed
      runs, including unprompted native runs) before settling all submissions
      in that run with the exact same immutable `RuntimeCompletion` object.
    - Aborted runs emit `turn.interrupted` + `turn.ended` (`interrupted`), emit
      no `turn.result`, and settle active submissions with `{ kind: 'stopped' }`.
    - Unexpected extension UI dialog requests (`select`, `confirm`, `input`,
      `editor`) are immediately cancelled so unattended sessions never wedge.
  - Interruption and teardown:
    - `interrupt()` never starts a dormant runtime; returns `{ status: 'idle' }`
      when idle and sends RPC `abort` returning `{ status: 'interrupted' }`
      while a run is active, leaving the session alive.
    - `stop()` synchronously fences new submissions, initiates orderly child
      teardown (stdin EOF -> SIGTERM -> SIGKILL via `SupervisedChild`),
      converges all started admissions, and cleans up owned resources.
  - Live `RuntimeActivity` emission:
    - Streams `assistant.reasoning`, `assistant.message`, `tool.call` (with
      action/summary/invocation/items classification for Pi's built-in tools
      and neutral metadata for MCP/extension tools), `context.compacted`,
      `session.title.changed`, `token.usage` (cumulative session totals +
      context usage), `turn.interrupted`, and `turn.ended`.
  - Cold `readRecentActivity`:
    - Reads the session's native JSONL file (active or closed), follows the
      active branch leaf chain, projects `assistant_message` and `tool`
      records, supports bounded reads, opaque cursor pagination, `includeTools`,
      and `transcriptPath`.
  - Diagnostics, onboarding, and state root:
    - Declares `pi --version` binary check and verifies Pi `>= 1.1.0`.
    - Implements `onboard.collect` (CLI binary path) and `operatorStateRoot`
      (`PI_CODING_AGENT_DIR` or `~/.pi/agent`).
  - Structured output (`outputSchema`, added via 2026-12-01 re-approval card):
    - Supports `context.outputSchema` via Pi's official terminating-tool
      extension pattern (`examples/extensions/structured-output.ts`): passes
      the schema via `DREAMUX_PI_OUTPUT_SCHEMA` child env to the bundled `-e`
      extension, registers `dreamux_structured_output` with
      `constrainedSampling: { type: "json_schema", strict: "prefer" }` and
      `terminate: true` (wrapping non-object root schemas in `{ value }` while
      hoisting `$defs`/`definitions` and unwrapping on execution), settles turns
      with the validated JSON string, and fails turns loudly when the model ends
      without calling `dreamux_structured_output`.
- Scope:
  - New Rush workspace package `packages/agent-runtime/pi`
    (`@excitedjs/agent-runtime-pi`) registered in `rush.json`.
  - Package unit/contract/boundary tests and README/LICENSE.
  - Documentation and maintenance reference updates noting
    `npm:@excitedjs/agent-runtime-pi`.
  - Rush change files for published/modified packages.
- Non-goals:
  - Adding `builtin:pi` or making `@excitedjs/dreamux` depend on
    `@excitedjs/agent-runtime-pi`.
  - In-process Pi SDK embedding (`@earendil-works/pi-coding-agent` runtime
    dependency).
  - Any Core (`packages/dreamux/src/**`) or `@excitedjs/dreamux-types` /
    `@excitedjs/dreamux-utils` contract changes.
  - Managing Pi installation, OAuth/API-key auth, or model catalogs.
  - Implementing dynamic mid-session model/effort switching (no neutral
    `AgentRuntime` method exists).
- Constraints and invariants:
  - `@excitedjs/agent-runtime-pi` depends only on `@excitedjs/dreamux-types`
    and `@excitedjs/dreamux-utils`, never on `@excitedjs/dreamux`.
  - No synchronous blocking IO in `src/**` (`rush lint`).
  - All files under the 700-line ESLint cap with cohesive responsibility
    boundaries.
  - Strict LF JSONL framing on stdout (no Node `readline`).
  - Full Rush `build`, `lint`, `test`, `typecheck:tests`, and KB validation
    (`node .agents/scripts/check.mjs`) must pass.

## Acceptance criteria

1. `npm:@excitedjs/agent-runtime-pi` exposes a valid default
   `AgentRuntimeProviderFactory<PiConfig>` and `./config` subpath export, with
   no dependency on `@excitedjs/dreamux` or third-party runtime packages.
2. Config reader aligns with `bin`, `model`, `effort`, `extra_args`, and
   `extra_env`, rejects invalid types/empty strings via `RuleViolation`, and
   tolerates unknown keys.
3. Fresh start publishes Pi's `sessionId` and `ready` durably via `get_state`;
   resume locates and opens the exact session file and fails loud on missing or
   mismatched sessions without falling back to fresh or blocking on stdin.
4. Core MCP servers (`exposure: "direct"` via static `-e` extension reading
   child env), skill roots (`--skill`), and `systemPrompt.append`
   (`--append-system-prompt`) apply without writing to the workspace or
   persisting secrets to disk.
5. Submissions use `streamingBehavior: "steer"` (`user`/default) vs
   `"followUp"` (news triggers), classify pre-admission failures vs ambiguous
   transport loss accurately, emit `turn.result` once before settling folded
   submissions with object-identical `RuntimeCompletion`, and cancel
   unattended extension UI dialogs.
6. Live `RuntimeActivity` (`assistant.reasoning`, `assistant.message`,
   `tool.call`, `context.compacted`, `session.title.changed`, `token.usage`,
   `turn.interrupted`, `turn.ended`), `interrupt()`, and `stop()` satisfy the
   neutral contracts under deterministic child-process tests.
7. Cold `readRecentActivity` reads active and closed Pi v3 JSONL sessions,
   respects active branch lineage, pagination cursors, `includeTools`, and read
   bounds, and surfaces neutral `AgentActivityError` reasons.
8. `outputSchema` registers `dreamux_structured_output` via the bundled `-e`
   extension (`constrainedSampling` + `terminate: true`), returns validated JSON
   as `resultText`, and fails turns loudly when omitted; diagnostics enforce
   Pi `>= 1.1.0`; `operatorStateRoot` resolves Pi's agent directory.
9. Rush `update`, `build`, `lint`, `test`, `typecheck:tests`, and
   `node .agents/scripts/check.mjs` all pass.

## Decisions and unknowns

- Confirmed operator decisions:
  1. **Distribution form (2026-12-01)**: Operator selected
     "外部 npm provider (Recommended)" — standalone external package
     `@excitedjs/agent-runtime-pi` (`packages/agent-runtime/pi/`), loaded via
     `npm:@excitedjs/agent-runtime-pi`, not depended on by `@excitedjs/dreamux`
     and not in `ALWAYS_LOADED_PLUGIN_REFS`.
  2. **Integration mechanism (2026-12-01)**: Operator selected
     "子进程 pi --mode rpc (Recommended)" — spawn operator-installed `pi` CLI
     in `--mode rpc` child processes, process-isolated, depending only on
     `@excitedjs/dreamux-types` and `@excitedjs/dreamux-utils`.
- Non-blocking assumptions (played back in solution approval card):
  - Operator manages `pi` CLI installation (`@earendil-works/pi-coding-agent`
    `>= 1.1.0`) and provider credentials/auth externally.
  - Because `pi` is not installed on this development host, verification uses
    deterministic fake-RPC child-process tests derived directly from Pi 1.7.0's
    compiled runtime source; live real-CLI smoke testing is recorded as a
    coverage limit.
- Blocking unknowns: None.

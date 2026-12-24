# Requirement

## Initial request

- Operator instruction (2026-12-25): remove the host-enforced per-turn inactivity timeout and process-reaping logic from both Antigravity ACP and Claude Code so all agent runtimes align with Codex, unAgent, and Pi ("这两个都去掉吧，就和 Codex 以及他们都对齐").

## Current alignment

- Status: Confirmed and approved for implementation on 2026-12-25.
- Confirmed current behavior and evidence:
  - `@excitedjs/agent-runtime-antigravity` (`packages/agent-runtime/antigravity/src/acp/runtime.ts`) enforces a hard-coded 10-minute wire-inactivity timer (`ACP_TURN_IDLE_TIMEOUT_MS = 600_000`) while any `session/prompt` request is pending. When 600 seconds pass without an inbound main-session `session/update`, terminal response, or `RequestError`, it calls `transportLost(new Error('Antigravity ACP turn timed out without wire progress'))`, which closes the ACP connection, kills the entire supervised `agy` process group via `SupervisedChild.stop()` (`SIGTERM` -> `SIGKILL`), fails pending submissions, emits `turn.ended` (`failed`), and marks the runtime `degraded`.
  - In live operation, healthy `agy acp` sessions waiting on a native background shell command (for example `gh pr checks --watch`) or a native subagent running for more than 10 minutes produce no main-session `session/update` frames while the background work or subagent is actively executing, causing Dreamux to terminate the live `agy` process group and abort the in-progress work.
  - `@excitedjs/agent-runtime-claude-code` (`packages/agent-runtime/claude-code/src/runtime.ts`, `rpc.ts`, `supervisor.ts`, `types.ts`) enforces an analogous hard-coded 10-minute stream-inactivity timer (`CLAUDE_CODE_TURN_TIMEOUT_MS = 600_000`) while any submitted request remains unanswered. Silence on `stdout` for 600 seconds (for example during a long-running foreground shell command or silent MCP tool call) logs a stall, fails all pending requests, calls `reapOnTimeout(error)`, emits `turn.ended` (`failed`), marks the runtime `degraded`, and terminates the `claude` process group via `SupervisedChild.stop()`.
  - By contrast, `@excitedjs/agent-runtime-codex`, `@excitedjs/agent-runtime-unagent`, `@excitedjs/agent-runtime-pi`, and Antigravity's `stream-json` / `tmux` transports do not enforce a host-side per-turn inactivity timeout or kill the child process when a turn is silent.
- Desired outcome:
  - Neither `@excitedjs/agent-runtime-antigravity` (ACP) nor `@excitedjs/agent-runtime-claude-code` terminates or degrades a running child process due to per-turn wire/stream inactivity. All Dreamux agent runtimes follow one uniform posture: a live resident runtime waits until the native turn finishes, the process/transport actually fails, or the operator explicitly interrupts/stops it (`/stop`, `interrupt()`, `stop()`).
- Desired behavior:
  - Remove `ACP_TURN_IDLE_TIMEOUT_MS`, `idleTimer`, `ensureIdleTimer`, `resetIdleTimer`, `syncIdleTimer`, and `clearIdleTimer` from `AcpRuntime`.
  - Remove `CLAUDE_CODE_TURN_TIMEOUT_MS`, `turnTimeoutMs`, `reapOnTimeout`, `timer`, `armIdleTimer`, and `clearIdleIfEmpty` from `ClaudeCodeRuntime`, `ClaudeCodeSessionSpec`, `LiveClaudeCodeSession`, and `ClaudeCodeStreamRpc`.
  - Preserve all other failure, exit, stop, and interrupt semantics unchanged: unexpected child exit or transport/connection loss still fails pending requests, emits `turn.ended` (`failed`), and marks the runtime `degraded`; explicit `interrupt()` and `stop()` still cancel/stop in-flight work cleanly.
  - Preserve retired config compatibility: `turn_timeout_ms` in `agents[].config` for `builtin:claude-code` remains tolerated and ignored on load (R21).
- Scope:
  - `packages/agent-runtime/antigravity` (ACP runtime, unit tests, package README if affected).
  - `packages/agent-runtime/claude-code` (runtime, supervisor, rpc, types, unit tests, package README).
  - `.agents/` knowledge base (`domains/provider-runtime.md`, `product/README.md`) and Rush change files (`common/changes/`).
- Non-goals:
  - Changing Codex startup `initialize` handshake timeout (`packages/agent-runtime/codex/src/handshake.ts`) or `tmux` input-submission / pane-capture timeouts.
  - Adding a new configurable turn timeout, heartbeat probe, or fallback recovery timer.
  - Changing `Core` `RuntimeGeneration` degraded recovery, `SupervisedChild.stop()`, or `interrupt()` / `/stop` behavior.
  - Changing `config.json` schema or persisted state formats.
- Constraints and invariants:
  - Net entropy reduction: remove the per-turn inactivity timer mechanism and its wiring across both providers without adding any replacement timer or probe; the only targeted addition is operator-approved `child.stdout` EOF/error transport-loss handling (with standard `stdin` error consumption) in `packages/agent-runtime/claude-code/src/supervisor.ts` to preserve real transport-loss convergence on POSIX (on Windows, `SupervisedChild`'s Job-assignment wrapper holds fd 1 open until target exit, matching Codex, Antigravity ACP, and Pi; accepted by operator on 2026-12-25).
  - Zero changes to public package exports or persisted file formats; no `BREAKING:` change notes.
  - Full repository gates must pass: `rush build`, `rush lint`, `rush test`, `rush typecheck:tests`, `node .agents/scripts/check.mjs`, `git diff --check`.

## Acceptance criteria

1. `AcpRuntime` in `@excitedjs/agent-runtime-antigravity` contains no per-turn wire-inactivity timer (`ACP_TURN_IDLE_TIMEOUT_MS` and all `idleTimer` methods removed); a silent pending `session/prompt` remains pending indefinitely until a wire response arrives, the transport/child fails, or `interrupt()`/`stop()` is called.
2. `ClaudeCodeRuntime`, `LiveClaudeCodeSession`, `ClaudeCodeSessionSpec`, and `ClaudeCodeStreamRpc` in `@excitedjs/agent-runtime-claude-code` contain no per-turn stream-inactivity timer (`CLAUDE_CODE_TURN_TIMEOUT_MS`, `turnTimeoutMs`, `reapOnTimeout`, `armIdleTimer`, `clearIdleIfEmpty` removed); a silent pending request remains pending indefinitely until a native `result`/command rejection arrives, the child exits/transport fails, or `interrupt()`/`stop()` is called.
3. Unexpected child exit, transport loss, `interrupt()`, and `stop()` continue to settle pending requests and emit `turn.ended` with unchanged failure/interruption parity across both providers.
4. Retired `turn_timeout_ms` in Claude Code `agents[].config` remains tolerated and ignored on load.
5. Package READMEs, `.agents/domains/provider-runtime.md`, and `.agents/product/README.md` accurately reflect the removal of host-enforced per-turn inactivity timeouts.
6. All required build, lint, test, `typecheck:tests`, KB check, and `git diff --check` gates pass.

## Decisions and unknowns

- Confirmed operator decisions:
  - 2026-12-25: "这两个都去掉吧，就和 Codex 以及他们都对齐" — remove per-turn inactivity timeout and process reaping from both Antigravity ACP and Claude Code so they align with Codex, unAgent, and Pi.
  - 2026-12-25: Approved `修复 Claude stdout EOF 断链检测` on interactive review-adjudication card for finding B1.
  - 2026-12-25: Approved `接受并记录 Windows 限制` on interactive review-adjudication card for Devbox PR #527 Review #6499124403 (keep `@excitedjs/dreamux-utils/src/windows-child.ts` unchanged; document that live-child fd-1 EOF detection is POSIX-only while unexpected child exit converges on all platforms).
- Assumptions: None.
- Blocking unknowns: None.

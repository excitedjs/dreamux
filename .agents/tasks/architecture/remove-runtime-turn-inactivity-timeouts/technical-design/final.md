# Technical Solution

## Overview

Remove the host-enforced 600-second per-turn inactivity timer and child-reaping path from both `@excitedjs/agent-runtime-antigravity` (ACP transport) and `@excitedjs/agent-runtime-claude-code`, and wire actual `child.stdout` EOF/error transport-loss detection (plus standard `stdin` error consumption) in `claude-code/src/supervisor.ts` per operator review ruling B1. This lowers conceptual and runtime entropy: every Dreamux agent runtime (`codex`, `unagent`, `pi`, `antigravity`, `claude-code`) now follows the exact same liveness model — wait for native turn settlement, react to actual child exit or transport failure, and rely on explicit `interrupt()` / `stop()` when the operator or host wants to abort work.

## Owning components and exact changes

### 1. `@excitedjs/agent-runtime-antigravity`

- **`packages/agent-runtime/antigravity/src/acp/runtime.ts`**:
  - Delete `export const ACP_TURN_IDLE_TIMEOUT_MS = 600_000`.
  - Delete `private idleTimer: NodeJS.Timeout | null = null`.
  - Delete `ensureIdleTimer()`, `resetIdleTimer()`, `syncIdleTimer()`, and `clearIdleTimer()`, and remove all call sites in `submit()`, `onUpdate()`, `onTerminal()`, `onRequestError()`, `stop()`, `terminateForFence()`, and `transportLost()`.
  - Keep `transportLost()` intact for real transport failures (child exit, process error, ACP connection close).
- **`packages/agent-runtime/antigravity/tests/acp-runtime.test.ts`**:
  - Remove the import of `ACP_TURN_IDLE_TIMEOUT_MS` and the two watchdog tests (`degrades stalled turns that produce no wire progress...`, `does not postpone the inactivity watchdog on periodic local submits...`).
  - Add a focused regression test verifying that an open ACP prompt without wire updates for an extended period (e.g. >10 minutes under fake timers) is **not** reaped or degraded, and still completes normally when the `PromptResponse` arrives (and still stops cleanly on `stop()`).

### 2. `@excitedjs/agent-runtime-claude-code`

- **`packages/agent-runtime/claude-code/src/runtime.ts`**:
  - Delete `const CLAUDE_CODE_TURN_TIMEOUT_MS = 600_000`.
  - Stop passing `turnTimeoutMs` to `createDefaultClaudeCodeSession(...)`.
- **`packages/agent-runtime/claude-code/src/types.ts`**:
  - Remove `turnTimeoutMs: number` (and its JSDoc) from `ClaudeCodeSessionSpec`.
- **`packages/agent-runtime/claude-code/src/supervisor.ts`**:
  - Stop passing `turnTimeoutMs` and `reapOnTimeout` when constructing `ClaudeCodeStreamRpc`.
  - Fail and reap the session on actual `child.stdout` `end`/`close`/`error` transport loss (with standard `stdin.on('error', () => undefined)` consumption) without adding any timer, so a live POSIX child that closes stdout cannot leave pending requests hung indefinitely. On Windows, `SupervisedChild`'s Job-assignment bootstrap wrapper holds fd 1 open until target exit (matching Codex, Antigravity ACP, and Pi), so the live-child closed-`stdout` regression test in `tests/session.test.ts` is POSIX-only (`it.skipIf(process.platform === 'win32')`).
- **`packages/agent-runtime/claude-code/src/rpc.ts`**:
  - Remove `turnTimeoutMs` and `reapOnTimeout` from `ClaudeCodeStreamRpcOptions`.
  - Remove `private timer: NodeJS.Timeout | null = null`, `clearIdleIfEmpty()`, `armIdleTimer()`, and all calls to them in `submit()`, `failWrite()`, `close()`, `onLine()`, `command_lifecycle`, and `result`.
- **`packages/agent-runtime/claude-code/README.md`**:
  - Remove references to "pending-request idle deadlines" and `reapOnTimeout(error)`.
- **`packages/agent-runtime/claude-code/tests/`**:
  - Remove `turnTimeoutMs` / `reapOnTimeout` / `reap` from test fixtures and assertions in `rpc.test.ts`, `session.test.ts`, `runtime.test.ts`, `runtime-background.test.ts`, `reasoning-activity.test.ts`, and `log-permissions.test.ts`.
  - Replace the timeout-reaping tests (`rpc.test.ts`: `reaps genuinely silent outstanding requests...` & `resets idle time...`; `session.test.ts`: `fails silent requests, reports the timeout once and reaps the child`) with a focused regression test confirming that silent pending requests stay pending without reaping after >10 minutes under fake timers and settle normally when `result` arrives or `stop()` is called.
  - Keep `tests/config-and-args.test.ts` verifying retired `turn_timeout_ms` is still tolerated and ignored on load.

- **`packages/dreamux/tests/member-native-order.test.ts`**:
  - Remove the now-deleted internal `turnTimeoutMs` / `reapOnTimeout` fields from its direct `ClaudeCodeStreamRpc` replay fixture.

### 3. Knowledge base and release metadata

- **`.agents/domains/provider-runtime.md`**:
  - Remove "or turn inactivity timeout" from the `turn.ended` failure-parity list (unexpected runtime failure covers child crash and socket/transport EOF).
  - Remove the 10-minute wire-inactivity watchdog (`ACP_TURN_IDLE_TIMEOUT_MS`) sentence from the Antigravity External Provider section.
- **`.agents/product/README.md`**:
  - Remove "or turn timeout" from the card terminal failure wording (unexpected process crash or transport drop reports 任务失败).
- **Rush change files (`common/changes/`)**:
  - Generate plain `patch` change notes via `node common/scripts/install-run-rush.js change` for `@excitedjs/agent-runtime-antigravity` and `@excitedjs/agent-runtime-claude-code` (0.x packages, no `BREAKING:` or `major`).

## Implementation boundary and non-goals

- Only `@excitedjs/agent-runtime-antigravity`, `@excitedjs/agent-runtime-claude-code`, the direct `ClaudeCodeStreamRpc` test fixture in `packages/dreamux/tests/member-native-order.test.ts`, `.agents/` KB/task files, and `common/changes/` are modified.
- `packages/dreamux/src`, `packages/dreamux-types`, `packages/dreamux-utils`, `packages/agent-runtime/codex`, `packages/agent-runtime/unagent`, `packages/agent-runtime/pi`, and `packages/channel/*` are untouched.
- No startup handshake timeout (Codex `initialize`) or tmux UI interaction deadline is touched.
- No new configuration key, timer, or liveness probe is introduced.

## Contracts, state, compatibility, and upgrade impact

- **Public exports**: Neither package exports the removed timeout symbols from its public barrel (`index.ts` or `config.ts`).
- **Config & persisted state**: Unchanged. `turn_timeout_ms` in Claude Code config remains ignored on load (R21). No maintenance skill update is needed because no config/state schema, validation, default, ownership, or meaning changes.
- **Upgrade impact**: Non-breaking (`patch`); existing installs upgrade seamlessly without rebuild or migration.

## Verification plan

1. Package-level targeted tests for `@excitedjs/agent-runtime-antigravity` and `@excitedjs/agent-runtime-claude-code`.
2. Full monorepo gates:
   - `node common/scripts/install-run-rush.js build`
   - `node common/scripts/install-run-rush.js lint`
   - `node common/scripts/install-run-rush.js test`
   - `node common/scripts/install-run-rush.js typecheck:tests`
3. Knowledge-base & hygiene gates:
   - `node .agents/scripts/check.mjs`
   - `git diff --check`
4. Independent implementation review via a fresh TeamMate before knowledge closeout and PR submission to `next`.

## Known limitations

- If a native `agy acp` or `claude` child process genuinely hangs without closing stdio or exiting, Dreamux will no longer automatically reap it after 10 minutes. Because native `/stop` (`interrupt()`) waits for a protocol reply or terminal frame from the child (ACP `session/cancel` terminal or Claude `control_response`/result), recovering a completely unresponsive child requires closing or restarting the agent (`stop()`), which directly terminates the process group. This matches the standing behavior of Codex, unAgent, and Pi.
- On Windows, `SupervisedChild` (`packages/dreamux-utils/src/windows-child.ts`) spawns a Job-assignment bootstrap wrapper that inherits and holds fd 1 open until the target exits. While unexpected child exits still converge immediately via `onExit` on Windows, a still-live Windows target closing fd 1 alone cannot deliver parent-side `stdout` EOF (matching Codex, Antigravity ACP, and Pi). Operator explicitly accepted this platform limitation on 2026-12-25 rather than modifying `@excitedjs/dreamux-utils`.

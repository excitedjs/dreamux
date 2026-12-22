# Verification

## Scope and baseline

- Base: `next` after #519 merged.
- Touched packages:
  - `@excitedjs/dreamux-types` (`src/activity.ts`)
  - `@excitedjs/feishu-transport` (`src/transport/cot.ts`, `tests/cot.test.ts`, `tests/public-api.test.ts`)
  - `@excitedjs/feishu-channel` (`src/cot/card.ts`, `src/cot/writer.ts`, `tests/helpers/fake-feishu-cot.ts`, `tests/feishu-cot.test.ts`)
  - `@excitedjs/agent-runtime-unagent` (`src/protocol.ts`, `src/rpc.ts`, `src/runtime.ts`, `tests/rpc-and-runtime.test.ts`)
  - `@excitedjs/agent-runtime-pi` (`src/activity-live.ts`, `src/rpc.ts`, `src/runtime.ts`, `tests/rpc-and-runtime.test.ts`)
  - `@excitedjs/agent-runtime-codex` (`src/events.ts`, `src/turn-manager.ts`, `src/runtime.ts`, `tests/codex-runtime.test.ts`)
  - `@excitedjs/agent-runtime-antigravity` (`src/acp/runtime.ts`, `src/stream-json/runtime.ts`, `src/tmux/terminal.ts`, `src/tmux/runtime.ts`, `tests/acp-runtime.test.ts`, `tests/stream-json-runtime.test.ts`, `tests/tmux-runtime.test.ts`)
  - `@excitedjs/agent-runtime-claude-code` (`src/types.ts`, `src/stream.ts`, `src/rpc.ts`, `src/runtime-activity.ts`, `src/runtime.ts`, `tests/rpc.test.ts`, `tests/runtime.test.ts`, `tests/runtime-background.test.ts`, `tests/session.test.ts`)

## Live Feishu COT wire probe (2026-12-22)

Four live COT probe cards were sent to Feishu and visually verified by the
operator in the Feishu client:

| Probe | Wire sequence | Observed client render |
| --- | --- | --- |
| A | Same-ms batch `[usage, end(429), RUN_ERROR]` | `end(429)` rendered above `usage`; header stayed `Context usage ...`; no `任务失败` |
| B | Monotonic `+1ms` batch `[usage, end(429), RUN_ERROR]` | Correct order (`usage` then `429`), but header stayed `429` text; no `任务失败` |
| C | Monotonic `+1ms` `[usage, end(429)]`, then separate batch `[RUN_ERROR]` after 600ms | Correct order (`usage` then `429`), but header stayed `429` text; no `任务失败` |
| D | Monotonic `+1ms` batch `[usage, end(429), RUN_ERROR]` + `completeCot(reason: 'error')` | Header `任务失败`, body `usage` then `429`, single `任务失败` footer |

## Local gates

| Command | Result |
| --- | --- |
| `node common/scripts/install-run-rush.js build` | PASS (12/12 packages) |
| `node common/scripts/install-run-rush.js lint` | PASS (12/12 packages; ESLint + Prettier including `max-lines` and no-sync-IO gates) |
| `node common/scripts/install-run-rush.js typecheck:tests` | PASS (11/11 test tsconfigs; 1 no-op `eslint-config`) |
| `DREAMUX_SKIP_LIVE_CODEX=1 node common/scripts/install-run-rush.js test` | PASS (11/11 test packages; 1 no-op `eslint-config`, plus targeted rerun after Round 3 fixes) |
| `node .agents/scripts/check.mjs` | PASS |

## Coverage limits and residual risks

- `DREAMUX_SKIP_LIVE_CODEX=1` excluded real-Codex live protocol/model tests
  during the local monorepo run; all deterministic Codex runtime, TurnManager,
  and event-collector unit tests ran and passed.
- The live Feishu rendering of monotonic timestamps + `RUN_ERROR` +
  `completeCot(error)` was verified in Probe D on 2026-12-22 before
  implementation; full end-to-end verification inside a restarted production
  daemon occurs after release/install.

## Independent review

Conducted across 3 rounds by an independent read-only reviewer (`gpt-astra`)
comparing the complete working tree against the base branch (`next`).

| Round | Severity | Area | Finding | Disposition | Evidence |
| --- | --- | --- | --- | --- | --- |
| 1 | Blocking | `unagent` (`rpc.ts`, `runtime.ts`) | Socket close before `daemon.shutdown` reply fell through to `failTransport()` (`failed`) during deliberate stop or startup rollback. | Fixed | Armed shutdown close policy (`shutdownClose`) before awaiting `daemon.shutdown`; replaced private-RPC test with real fake-daemon socket tests (`shutdown_drop`, `setup_required`, `crash_mid_turn`). |
| 1 | Blocking | `claude-code` (`runtime.ts`, `session.test.ts`) | Live child exit or lease-fence teardown before durable `ready` publication emitted `turn.ended`, preempting Core's `projectFailedEnd`. | Fixed | Added `ready` flag gating `endNativeTurn` across `stop()`, `onSessionExit()`, and `terminateForFence()`; aligned `session.test.ts` to synchronize on `degraded`/`stopping` and assert `nativeEnds === []` while preserving `start()` rejection checks. |
| 1 | Blocking | `codex` (`turn-manager.ts`) | Late `turn/start` ACK racing `EOF` settled as `stopped` while `turn.ended` was `failed`. | Fixed | Retained `teardownFailure` on `TurnManager.stop({ failure })` for late `bindSubmission` (after already-selected native completion); added same-tick ACK + `emitClose` regression test. |
| 1 | Blocking | `antigravity` (`tmux/runtime.ts`, `tmux/terminal.ts`) | Lease revocation on tmux invoked `closeNative(error)` and misreported lease fence as `failed` instead of `interrupted`. | Fixed | Added explicit `endStatus: 'failed' \| 'interrupted'` to `closeNative`; `fence.terminate` passes `'interrupted'`; added tmux lease-fence and crash regression tests. |
| 1 | Blocking | `claude-code` (`rpc.ts`, `runtime-activity.ts`) | Rejected command while an unstarted background turn was running emitted `command_failed`, prematurely ending the background turn and clearing tool metadata. | Fixed | Tracked `nativeTurnActive` so active background turns stay open across unrelated command rejections; added background `Bash` + refused command + `tool_result` + `result` interleaving test. |
| 1 | Non-blocking | `feishu-channel` (`fake-feishu-cot.ts`, `feishu-cot.test.ts`) | Tests only asserted final `completedReason`, not call order/count or quarantined failure path. | Fixed | Added deferred `appendCot` and `completeCalls` history asserting single call strictly after `appendCot(RUN_ERROR)` on normal and quarantined paths, and zero calls on completed/interrupted. |
| 2 | Blocking | `claude-code` (`rpc.ts`) | Post-result subagent lines carrying `parent_tool_use_id` re-armed `nativeTurnActive`, suppressing `command_failed` on subsequent rejected commands. | Fixed | Restricted `nativeTurnActive = true` to main-session lines (`parent_tool_use_id == null`); added parameterized `refused`/`discarded`/`cancelled` regression tests after subagent chatter. |
| 2 | Non-blocking | `feishu-channel` (`fake-feishu-cot.ts`, `feishu-cot.test.ts`) | `completeCalls` did not record or assert `messageId`. | Fixed | Recorded and asserted `messageId: card.messageId` in both normal and quarantined failure tests. |
| 3 | Final | Full diff | Holistic re-review across all 8 packages and task docs, including memory replay of 30 Claude Code scenarios and 5 Feishu scenarios. | **APPROVE** | Zero remaining findings. |

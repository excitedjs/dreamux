# Verification

## Local gates

Commands run after completing the pure-deletion removal across `@excitedjs/agent-runtime-antigravity`, `@excitedjs/agent-runtime-claude-code`, and the direct RPC test fixture in `packages/dreamux/tests/member-native-order.test.ts`:

- `node common/scripts/install-run-rush.js install` — passed.
- `node common/scripts/install-run-rush.js build` — passed across all workspace packages.
- `node common/scripts/install-run-rush.js lint` — passed across all workspace packages.
- `node common/scripts/install-run-rush.js typecheck:tests` — passed across all workspace packages (including `packages/dreamux/tests/member-native-order.test.ts`).
- `node common/scripts/install-run-rush.js test` — passed across all workspace packages (all non-core packages succeeded; `@excitedjs/dreamux` succeeded with expected live-model exclusion notice when `DREAMUX_RUN_LIVE_MODEL_GATE` is unset).
- `node common/scripts/install-run-rush.js change --verify --no-fetch --target-branch origin/next` — passed.
- `node .agents/scripts/check.mjs` — passed.
- `git diff --check` — passed.

## Coverage limits and residual risks

- Live model gates (`DREAMUX_RUN_LIVE_MODEL_GATE=1`) were not executed locally; unit tests cover silent >10-minute turns under fake timers (both normal completion and clean `stop()`) for `AcpRuntime` and `ClaudeCodeStreamRpc`, plus real-child silent session stability and unexpected child exit on all platforms in `packages/agent-runtime/claude-code/tests/session.test.ts`.
- Residual risk (accepted by operator): if a native `agy acp` or `claude` child process genuinely hangs without exiting (or closes stdout while staying alive without exiting), Dreamux no longer reaps it automatically after 10 minutes on any platform. Unexpected child exit still converges immediately via `onExit` on Linux, macOS, and Windows; recovering a completely unresponsive live child requires closing or restarting the agent (`stop()`), matching `codex`, `unagent`, and `pi`.

## Independent review and adjudication

An independent heterogeneous reviewer (`gpt-astra`) reviewed the full diff, followed by external PR reviews from Devbox on PR #527 ([Review #6499124403](https://github.com/excitedjs/dreamux/pull/527#pullrequestreview-6499124403), [Review #6499586994](https://github.com/excitedjs/dreamux/pull/527#pullrequestreview-6499586994), [Review #6500881973](https://github.com/excitedjs/dreamux/pull/527#pullrequestreview-6500881973)).

| Finding | Disposition | Evidence and reason | Operator ruling affected |
| --- | --- | --- | --- |
| B1 / R2 / PR #527 Review #6499124403 & #6500881973: synthetic live-child closed-`stdout` EOF fallback in `claude-code/src/supervisor.ts` | Reverted (rejected after cross-platform fallout) | Initially implemented as a `stdout` `end`/`close`/`error` listener, which caused three consecutive cross-platform regressions: backpressured `stdin` EPIPE, Windows Job-wrapper fd-1 incompatibility, and macOS XNU `kill EPERM` on the existing `preserves exit intent while start awaits durable identity publication` test (`stdout` EOF firing before XNU `waitpid()` reaps the exiting child). Reverted `stdout` EOF listener, `stdin` error listener, and POSIX-only EOF test to restore the pure-deletion design matching `pi`; real child exit converges uniformly via `onExit` on all platforms. | Operator approved `撤回 B1，回归纯删除方案` on interactive card (2026-12-25) |
| B2: `.agents/domains/provider-runtime.md` lines 818–821, 832–833, 882–883 still described the removed Claude Code idle timer and timeout callback | Accepted | Direct contradiction with the updated runtime behavior and Acceptance Criterion 5. Updated all three passages and added `supervisor.ts` / `tests/session.test.ts` to the `Source:` list. | In approved scope |
| N1: `packages/agent-runtime/claude-code/tests/fixtures/fake-claude-stream.mjs` lines 12–13 still referenced exercising the idle deadline | Accepted | Stale comment in an in-scope test fixture; updated to describe silent pending requests awaiting explicit stop. | In approved scope |
| N2: `packages/dreamux-types/src/activity.ts` line 178 still lists "turn timeout" as an example in the neutral `turn.ended` JSDoc | Rejected | `@excitedjs/dreamux-types` is the provider-neutral contract (external third-party providers may still report turn timeouts) and is outside the approved package boundary. | Preserves approved boundary |
| N3 & N4 & Devbox non-blocking nits: `/stop` vs `stop()` limitation wording, `member-native-order.test.ts` boundary note, stale README `Next action`, and ACP long-silence `stop()` regression test | Accepted | Clarified that recovering a completely unresponsive child requires `stop()` / close-or-restart, recorded `packages/dreamux/tests/member-native-order.test.ts` in the boundary, updated README `Next action`, and added a long-silence `stop()` regression test in `antigravity/tests/acp-runtime.test.ts`. | In approved scope |

## Knowledge closeout

- `.agents/tasks/architecture/remove-runtime-turn-inactivity-timeouts/` — updated (`README.md`, `requirement.md`, `technical-design/final.md`, `verification.md`).
- `.agents/product/README.md` — updated (removed "or turn timeout" from card terminal failure wording).
- `.agents/domains/provider-runtime.md` — updated (removed Antigravity ACP watchdog and Claude Code max-idle timer descriptions).
- `packages/agent-runtime/claude-code/README.md` — updated (removed pending-request idle deadline and `reapOnTimeout` descriptions).
- Directory `CLAUDE.md`, `.agents/glossary.md`, `.agents/root.md`, and `packages/dreamux/skills/dispatcher/dreamux-maintenance/` — N/A (no config/state schema, default, validation, routing, or term definitions changed; retired `turn_timeout_ms` remains ignored under R21).

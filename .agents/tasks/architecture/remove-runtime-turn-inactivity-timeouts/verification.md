# Verification

## Local gates

Commands run after implementing the complete removal across `@excitedjs/agent-runtime-antigravity`, `@excitedjs/agent-runtime-claude-code` (including `stdout` EOF transport-loss handling and `stdin` error consumption in `supervisor.ts`), and the direct RPC test fixture in `packages/dreamux/tests/member-native-order.test.ts`:

- `node common/scripts/install-run-rush.js install` — passed.
- `node common/scripts/install-run-rush.js build` — passed across all workspace packages.
- `node common/scripts/install-run-rush.js lint` — passed across all workspace packages.
- `node common/scripts/install-run-rush.js typecheck:tests` — passed across all workspace packages (including `packages/dreamux/tests/member-native-order.test.ts`).
- `node common/scripts/install-run-rush.js test` — passed across all workspace packages (all 10 non-core packages succeeded; `@excitedjs/dreamux` succeeded with expected live-model exclusion notice when `DREAMUX_RUN_LIVE_MODEL_GATE` is unset).
- `node .agents/scripts/check.mjs` — passed.
- `git diff --check` — passed.

## Coverage limits and residual risks

- Live model gates (`DREAMUX_RUN_LIVE_MODEL_GATE=1`) were not executed locally; unit tests cover silent >10-minute turns under fake timers for both `AcpRuntime` and `ClaudeCodeStreamRpc`, plus real-child silent session stability and closed-`stdout` transport loss in `packages/agent-runtime/claude-code/tests/session.test.ts`.
- Residual risk (accepted by operator): if a native `agy acp` or `claude` child process genuinely hangs without exiting or closing stdio, Dreamux no longer reaps it automatically after 10 minutes. Because native `/stop` (`interrupt()`) waits for a protocol reply or terminal frame from the child, recovering a completely unresponsive child requires closing or restarting the agent (`stop()`), matching `codex`, `unagent`, and `pi`.

## Independent review and adjudication

An independent heterogeneous reviewer (`gpt-astra`) reviewed the full working-tree diff across both providers, tests, and KB records (including real-child / OS-pipe verification across 12 scenarios) and performed a holistic re-review after the first round of fixes.

| Finding | Disposition | Evidence and reason | Operator ruling affected |
| --- | --- | --- | --- |
| B1: `claude-code/src/supervisor.ts` lacked `child.stdout` EOF transport-loss handling once the 600s idle timer was removed | Accepted | Real-pipe reproduction confirmed a live child closing fd 1 left pending requests hung forever (unlike Codex and Antigravity ACP). Wired `stdout` `end`/`close`/`error` into existing one-shot `onChildExit` + `stop()` teardown and added a live-child regression test in `session.test.ts`. | Operator approved on interactive card (2026-12-25) |
| B2: `.agents/domains/provider-runtime.md` lines 818–821, 832–833, 882–883 still described the removed Claude Code idle timer and timeout callback | Accepted | Direct contradiction with the updated runtime behavior and Acceptance Criterion 5. Updated all three passages. | In approved scope |
| N1: `packages/agent-runtime/claude-code/tests/fixtures/fake-claude-stream.mjs` lines 12–13 still referenced exercising the idle deadline | Accepted | Stale comment in an in-scope test fixture; updated to describe silent pending requests awaiting explicit stop. | In approved scope |
| N2: `packages/dreamux-types/src/activity.ts` line 178 still lists "turn timeout" as an example in the neutral `turn.ended` JSDoc | Rejected | `@excitedjs/dreamux-types` is the provider-neutral contract (external third-party providers may still report turn timeouts) and is outside the approved package boundary. | Preserves approved boundary |
| N3: Task docs stated `/stop` recovers a completely hung child | Accepted | Both ACP (`session/cancel`) and Claude (`interrupt`) wait on native protocol replies; updated `technical-design/final.md` and `verification.md` to state that `stop()` / close-or-restart is the guaranteed escape hatch for an unresponsive child. | In approved scope |
| N4: Task README boundary omitted `packages/dreamux/tests/member-native-order.test.ts` | Accepted | Added the direct `ClaudeCodeStreamRpc` test fixture update to the task README boundary record. | In approved scope |
| R2: `child.stdin` lacked an `'error'` listener in `claude-code/src/supervisor.ts`, risking unhandled `EPIPE` if the child exits/is killed during a backpressured write | Accepted (minimal 1-line fix); extra abstraction / compound-scenario hardening rejected | Added the standard one-line `stdin.on('error', () => undefined)` matching `antigravity/src/acp/runtime.ts` and `stream-json/runtime.ts`. Rejected over-defensive transport redesign and compound-trigger test machinery per operator reminder and engineering whitepaper §1. | Operator advised caution against reviewer over-defense (2026-12-25) |

## Knowledge closeout

- `.agents/tasks/architecture/remove-runtime-turn-inactivity-timeouts/` — updated (`README.md`, `requirement.md`, `technical-design/final.md`, `verification.md`).
- `.agents/product/README.md` — updated (removed "or turn timeout" from card terminal failure wording).
- `.agents/domains/provider-runtime.md` — updated (removed Antigravity ACP watchdog and Claude Code max-idle timer descriptions).
- `packages/agent-runtime/claude-code/README.md` — updated (removed pending-request idle deadline and `reapOnTimeout` descriptions).
- Directory `CLAUDE.md`, `.agents/glossary.md`, `.agents/root.md`, and `packages/dreamux/skills/dispatcher/dreamux-maintenance/` — N/A (no config/state schema, default, validation, routing, or term definitions changed; retired `turn_timeout_ms` remains ignored under R21).

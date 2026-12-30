# Verification

## Automated Verification Gates (PR #530 Review-Fix Pass)

All monorepo verification gates passed across all 13 packages on the final PR #530 review-fix working tree (zero commit hashes recorded per task-record rules):

- `node common/scripts/install-run-rush.js build`: **PASS** (13/13 packages: 10 built, 3 up-to-date).
- `node common/scripts/install-run-rush.js lint`: **PASS** (13/13 packages — ESLint including the 700-code-line cap, no-sync-IO ban, and `PROVIDER_PACKAGES_BAN` blocking `@excitedjs/dreamux-plugin-swarm` from Core `src/**`; Prettier; `.dependency-cruiser.cjs`; and `knip`).
- `./node_modules/.bin/depcruise --config .dependency-cruiser.cjs src` (in `packages/dreamux`): **PASS** (`0 violations`, 247 modules, 1,285 dependencies).
- `node common/scripts/install-run-rush.js typecheck:tests`: **PASS** (12/12 test packages; 1 no-op).
- `DREAMUX_SKIP_LIVE_CODEX=1 node common/scripts/install-run-rush.js test`: **PASS** (12/12 test packages).
  - Full parallel sweep passed 11/12 packages including `@excitedjs/dreamux` (expected `DREAMUX_SKIP_LIVE_CODEX=1` live-Codex warning only), `@excitedjs/feishu-channel`, `@excitedjs/dreamux-plugin-swarm` (45/45 tests), `@excitedjs/dreamux-plugin-bootstrap`, and `@excitedjs/dreamux-types`.
  - Untouched `@excitedjs/agent-runtime-antigravity` hit one transient `tmux` server flake (`tests/tmux-runtime.test.ts`, `server exited unexpectedly` under parallel load) and passed cleanly on a single isolated rerun (`DREAMUX_SKIP_LIVE_CODEX=1 rush test --only @excitedjs/agent-runtime-antigravity`).
- `node .agents/scripts/check.mjs`: **PASS** (91 task records checked; 531 KB files reachable from `root.md`).
- `git diff --check`: **PASS** (0 whitespace/conflict-marker issues).
- Rush change files (`common/changes/`): 0.x-compliant change files are present for all four modified published packages (`@excitedjs/dreamux-types` `minor`, `@excitedjs/dreamux` `patch`, `@excitedjs/dreamux-plugin-swarm` `patch`, `@excitedjs/feishu-channel` `patch`), with zero `major`, `BREAKING:`, `Rebuild:`, or `Review:` entries. The initial PR #530 commit passed `rush change --verify --target-branch origin/next --no-fetch` and the mandatory pre-commit hook (`gitleaks 8.30.1` + `common/scripts/check-internal-content.mjs`); both gates will run again when committing the review-fix pass.

## Coverage Limit

- Live Codex integration tests were skipped via `DREAMUX_SKIP_LIVE_CODEX=1` because the remote verification VM does not install the `codex` binary; provider-neutral runtime contract behavior was verified with `ControlledRuntimeProvider` and all unit/integration suites.

## Independent Audit Summary

### Initial Refactor Pass

An independent verifier audited the initial PR #530 refactor diff against `next` across `@excitedjs/dreamux-types`, `@excitedjs/eslint-config`, `@excitedjs/dreamux`, and `@excitedjs/dreamux-plugin-swarm`, confirming:

- Neutral MCP contracts (`packages/dreamux-types/src/mcp.ts`) and `PROVIDER_PACKAGES_BAN` coverage for `@excitedjs/dreamux-plugin-swarm`.
- Cohesive decomposition of `plugin/launch-draft.ts`, `service/team/{worktree,roster}.ts`, and `service/agent/{launch-refresh,completion-reporter}.ts` without single-caller closure bags or sync IO.
- Targeted fixes and regression tests for the verified PR #529 concurrency and Swarm defects: deduplicated `RuntimeGeneration.stopRuntime()`, swap-to-start handoff for concurrent member completions, happens-before refresh coalescing, `interrupt()` / `isBusy()` / `activeOnly` fixes, post-`AdmissionLedger` `leaderInput`, post-commit `dispatcher.hooks.team` / `LaunchDraft.onAccepted`, `advanceReadCursors` self/`[stall]` handling, `Object.hasOwn` prototype-key safety, removal of doorbell `sourceId` from Core `AdmissionLedger`, 512-entry bounded `boardTail`, `O(1)` quiet-tick watchdog, deferred `addWorkers` announcement / rollback / `ambiguous` reporting, post-crash `stopped` status / Core-closed borrower unblock, recursive helper `[done]` routing, and `SwarmDomainError` separation.

### PR #530 Review-Fix Pass (`#1`–`#12`)

External PR #530 review identified real regressions, residual gaps, and two behavior decisions that were resolved under explicit 2026-12-30 operator rulings and re-verified by independent adversarial audit:

- **`#1` (`service/team/service.ts`)**: Added a second `this.assertOpen()` after `await runLeaderInputHook(...)` in `TeamService.submitInput` so a force dissolve starting while `leaderInput` is suspended rejects with `TeamClosedError` before display projection or runtime submission; covered for both `refreshLaunch = false` and `refreshLaunch = true` in `plugin-platform-extensions.test.ts`.
- **`#2` (`plugin/launch-draft.ts`)**: Removed `skippedSkills` gating on `onAccepted` so an unreadable Core/identity required skill root degrades only `skillSources` while merged `instructions`/`mcpServers` still invoke `onAccepted` on commit; verified in `plugin-hooks.test.ts` and `external-swarm-plugin.test.ts` (no repeated refresh loop on persisted-active Swarm).
- **`#3` (Operator ruling — `launch-options.ts`, `launch-draft.ts`)**: Removed `allowMcpServers` and the redundant `ordinary ? delegates : []` guard, restoring PR #529 behavior where Core permits plugin MCP servers on locked Workflow TeamMates while Swarm excludes Workflow agents itself via `swarm.json`; verified in `plugin-platform-extensions.test.ts` and `external-swarm-plugin.test.ts`.
- **`#8` (Operator ruling Option B1 — `dreamux-types/src/teammate.ts`, `conversation-projection.ts`, `agent/launch-refresh.ts`, `agent/service.ts`, `feishu-channel/src/cot/adapter.ts`)**: Replaced Gen-1 `turn.ended` suppression with neutral `TeammateActivityEvent.continues = true` while `LaunchRefreshGate.hasPendingRefresh()` is true, and updated `FeishuCotAdapter.finishCard` to render verbose failure `reason` and clear `openCalls` without detaching or reaping the active card when `continues === true`; verified in `plugin-platform-extensions.test.ts` and `feishu-cot.test.ts` (completed, failed with `reason`, and subsequent terminal end).
- **`#5` (`service/mcp/plugin-delegates.ts`)**: Validated every adapted plugin MCP return with `assertDelegateResult(mapped, call.name)` inside `McpLeaseRegistry.invoke`'s catch boundary; verified across 8 malformed result shapes (checking both error return and server error log) in `mcp-delegate-catalog.test.ts`.
- **`#4`, `#6`, `#7`, `#9`, `#11` (`packages/plugins/swarm/src/`)**: Re-validated live caller/channels inside `onCreated`'s store lock against concurrent `channel archive`; moved `board.posted` emission to a `finally` block gated by `announcementEmitted`; preserved non-`SwarmDomainError` `cause` / `AggregateError` when all `addWorkers` shards fail on unexpected errors; replaced full-array cold scans with early-stopping `forEachBoardEntry` (`readEntriesAfter`, rolling `O(limit)` `readLatestEntries`, `readEntriesBySeqs`, `O(1)` `advanceReadCursors`, bounded `deliverDoorbells`); folded `status.ts` back into `coordinator.ts` (11-module acyclic DAG); verified in `swarm-plugin.test.ts` (45/45 tests).
- **`#10` (`service/team/{service,types}.ts`)**: Narrowed internal `TeamService.closed` to `Promise<TeamClosedFact | null>`, resolving `null` via `retireUnclosed()` on unclosed discard (`abandonCreated` write failure or failed `rebuild`) instead of fabricating `closed_at`, while keeping public `Team.closed: Promise<unknown>` unchanged; verified in `team-create-recovery.test.ts`.
- **`#12` (Verification & KB reconciliation)**: Replaced overbroad verification claims with bounded observed results across both passes, aligned `requirement.md`, `technical-design/final.md`, affected `.agents/domains/` pages, `.agents/product/README.md`, `dreamux-maintenance`, and `common/changes/`.

### Test-Diff & Size Audit Notes

- Modified existing tests were reviewed against their source contracts: `degraded-runtime-recovery.test.ts` replaced its `secondStopStarted` (`stopCount >= 2`) wait with a `RuntimeGeneration.prototype.stopRuntime` spy plus `expect(stopCount).toBe(1)` to match deduplicated stopping; `plugin-hooks.test.ts` and `plugin-platform-extensions.test.ts` were updated to match operator rulings `#3` and `#8` Option B1 and `#2` `onAccepted` retention; `team-teammate-contract.test.ts` added `'continues'` to `keyof TeammateActivityEvent`. No load-bearing contract assertions were weakened.
- All modified and newly added `packages/*/src/**/*.ts` files pass ESLint's 700-code-line cap (`plugins/swarm/src/`: `coordinator.ts` 429, `board.ts` 359, `roster.ts` 486, `store.ts` 523; `dreamux/src/`: `service/team/service.ts` <= 660, `service/agent/service.ts` 662, `plugin/hooks.ts` 290, `plugin/launch-draft.ts` <= 415, `service/agent/launch-refresh.ts` 260). Non-blocking note: `packages/channel/feishu-channel/src/cot/adapter.ts` grew from 690 to **697/700** code lines (passes lint; candidate for future decomposition if further COT work lands there).

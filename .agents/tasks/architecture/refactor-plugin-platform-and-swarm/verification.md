# Verification

## Automated Verification Gates

All monorepo verification gates passed across all 13 packages on the final refactor state (zero commit hashes recorded per task-record rules):

- `node common/scripts/install-run-rush.js build`: **PASS** (13/13 packages).
- `node common/scripts/install-run-rush.js lint`: **PASS** (13/13 packages — ESLint including the 700-code-line cap, no-sync-IO ban, and `PROVIDER_PACKAGES_BAN` blocking `@excitedjs/dreamux-plugin-swarm` from Core `src/**`; Prettier; `.dependency-cruiser.cjs` with 0 violations across 223 modules / 1,214 edges; and `knip`).
- `node common/scripts/install-run-rush.js typecheck:tests`: **PASS** (12/12 test packages; 1 no-op).
- `DREAMUX_SKIP_LIVE_CODEX=1 node common/scripts/install-run-rush.js test`: **PASS** (12/12 test packages).
  - Full parallel sweep passed 11/12 packages including `@excitedjs/dreamux` (all suites including `degraded-runtime-recovery.test.ts`, `plugin-platform-extensions.test.ts`, `external-swarm-plugin.test.ts`, `plugin-hooks.test.ts`, `team-create-recovery.test.ts`, `mcp-delegate-catalog.test.ts`, and `worktree-manager.test.ts`), `@excitedjs/dreamux-plugin-swarm` (40/40 tests), `@excitedjs/dreamux-plugin-bootstrap`, `@excitedjs/dreamux-types`, and `@excitedjs/feishu-channel`.
  - Untouched `@excitedjs/agent-runtime-antigravity` hit one transient `tmux` server flake (`tests/tmux-runtime.test.ts`, `server exited unexpectedly` under parallel load) during the final sweep and passed cleanly on immediate isolated re-run (`DREAMUX_SKIP_LIVE_CODEX=1 rush test --only @excitedjs/agent-runtime-antigravity`; it had also passed in the preceding full sweep).
- `node .agents/scripts/check.mjs`: **PASS** (all task records and KB links/source paths verified).
- `git diff --check`: **PASS** (zero whitespace/conflict-marker issues).
- `node common/scripts/install-run-rush.js change --verify --target-branch origin/next --no-fetch`: **PASS** (0.x Rush change files verified for `@excitedjs/dreamux-types`, `@excitedjs/dreamux`, and `@excitedjs/dreamux-plugin-swarm`).
- Mandatory pre-commit gate (`gitleaks 8.30.1` + `common/scripts/check-internal-content.mjs`): **PASS**.

## Coverage Limit

- Live Codex integration tests were skipped via `DREAMUX_SKIP_LIVE_CODEX=1` because the remote verification VM does not install the `codex` binary; provider-neutral runtime contract behavior was verified with `ControlledRuntimeProvider` and all unit/integration suites.

## Independent Holistic Audit Summary

An independent adversarial verifier reviewed the complete diff against `next` (`packages/**`), confirming:

- Every verified PR #529 defect is resolved at the root across Core and `@excitedjs/dreamux-plugin-swarm`:
  - Core: concurrent double `runtime.stop()` racing `prepareLaunch()`, Turn-1 `turn.ended` prematurely closing Feishu COT Card 2 during `waitIdle()`, dropped concurrent member completions during launch refresh, uncoalesced back-to-back refreshes, `interrupt()` thrown-error / concurrent-`/stop` / idle-settlement windows, `isBusy()` / `leaderBusy()` blind windows, `activeOnly: true` mid-close throws, `leaderInput` running before `assertOpen()` / `AdmissionLedger`, `dispatcher.hooks.team` pre-commit/pre-recovery leaks, premature `LaunchDraft.onAccepted`, locked Workflow agents receiving plugin MCP servers, malformed plugin MCP envelopes escaping `McpLeaseRegistry` logging, and missing Core-to-Swarm `PROVIDER_PACKAGES_BAN` coverage.
  - Swarm: `advanceReadCursors` wedging behind self-authored or `[stall]` posts (and lagging cursors behind the 512-entry tail), `@constructor`/`#constructor` prototype-key lookups crashing doorbells and disabling `StallWatchdog`, doorbell `sourceId` keys polluting Core's global `AdmissionLedger`, unbounded in-memory board growth and 30-second full-state clones, `addWorkers` destructive `finally` rollback / pre-`onCreated` phantom posts / misleading `ambiguous` reporting / concurrent group-prefix races, post-crash `stopped` status drift and Core-closed borrower kill deadlock, recursive helper `[done]` prompt misrouting, and blanket MCP error catching.
- Zero load-bearing tests were weakened; existing tests were strengthened for post-commit `onAccepted`, post-record `dispatcher.hooks.team`, non-swallowing host-close assertions, and deduplicated `RuntimeGeneration.stopRuntime()`.
- All 41 modified/new `packages/*/src/**/*.ts` files stay comfortably below the 700-code-line ESLint cap with zero single-caller closure-bag exiles and zero sync IO (`service/team/service.ts`: 654, `service/agent/service.ts`: 662, `plugin/hooks.ts`: 290, `plugin/launch-draft.ts`: 411, `service/agent/launch-refresh.ts`: 260, `service/agent/turn.ts`: 188, `plugins/swarm/src/board.ts`: 346, `plugins/swarm/src/coordinator.ts`: 305, `plugins/swarm/src/roster.ts`: 473, `plugins/swarm/src/store.ts`: 479).

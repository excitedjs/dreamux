# Verification Record: Plugin Platform Extensions & External Swarm Plugin

## Independent Architecture Review

- Reviewer: `tm-arch-swarm-nae0` (`gpt-astra`, read-only audit before implementation).
- All 5 Blocking findings and Important refinements were reconciled into `technical-design/final.md` before coding began:
  - Session-preserving launch refresh gated atomically inside `AgentService` without violating issue #63 non-blocking inbound delivery.
  - Termination proof on launch refresh stop failure (never reusing a stripped-lease runtime).
  - `TeammateLaunchDraft.suppressDefaultMemberChannel` suppressing built-in `teammate` MCP tools, native reporting, and requested completion pushback across both initial spawn and post-restart reopen without mutating `identity.json`.
  - Pure `validateMcpToolCatalog` moved to foundation `packages/dreamux/src/mcp/catalog.ts` so `plugin/hooks.ts` validates plugin MCP servers atomically per tap before merging.
  - External `@excitedjs/dreamux-plugin-swarm` bootstrapped on npm (`0.0.0-bootstrap.0`) with OIDC trusted publishing configured, enabled with `shouldPublish: true` in `rush.json` (initial `minor` change file from `0.0.0`), and referenced only in `packages/dreamux/package.json` `devDependencies` for E2E verification.

## Independent Implementation Reviews (Rounds 1–5)

- Reviewer: `tm-review-swarm-impl-x9zel7` (`gpt-astra`, read-only verification against compiled outputs and controlled runtimes).
- **Round 1 -> Round 2**: Fixed truncated `board.jsonl` EOF repair (`store.ts`), then-current channel visibility rules for mentions and doorbells, alias/group reservation mutual exclusion, `LaunchRefreshGate` non-blocking #63 compliance + host-close abort on failing stop, frozen `teammateLaunch` context, `onAccepted` merge callback, and `activeOnly` doorbell send.
- **Round 2 -> Round 3**: Fixed atomic `LaunchRefreshGate.acquirePreSubmit()` + synchronous post-swap pre-submit ownership, preserved `ambiguous` spawn mappings, bound worker `SwarmCaller` to `concreteName`, split `teammateLaunch` into fail-closed `swarm-isolation` + `swarm-tools` taps, protected live `inherit` borrowers on `share` worktrees, hardened per-tap `plugin/hooks.ts` validation, and derived `StallWatchdog` dedupe/cooldown from persisted `kind: 'stall'` entries.
- **Round 3 -> Round 4**: Serialized worktree borrow vs. close with ref-counted `activeHelperAdds` + post-reservation Core snapshot, split `SwarmStore.withStateLock` (`swarm.json` only, independent of `plan.json` / `board.jsonl`), verified worker tool acceptance via `draft.onAccepted`, excluded archived channels from watchdog and stall append, and unified `isMemberCollaborating` across mentions, doorbells, watchdog, and status.
- **Round 4 -> Round 5 (Converged: 0 Blocking)** & **Independent Entropy Audit (`tm-entropy-audit-kne3046a` vs. `tm-review-swarm-impl-x9zel7`)**: After 2 direct peer-debate rounds between the correctness reviewer and a dedicated entropy/over-defense auditor (`gpt-astra`), both agreed 100% on a clean Keep vs. Delete/Simplify prescription:
  - Fixed worktree ownership boundary: `TeamPluginMembersPort.close()` now returns Core's authoritative `{ worktree: { path, branch, cleanupState } }` so Swarm never probes the filesystem with `stat()`.
  - Simplified Core: `LaunchRefreshGate` reuses `InFlightWork`, `team/plugin-port.ts` reuses `repoWorktree` and `toSubmissionResult` (removing unused `turnId` and dead `'appended'` branch), and `mcp/plugin-delegates.ts` makes `guard` required and drops duplicate result assertions.
  - Stripped over-defense in Swarm: deleted blanket `EACCES` suppression / `mayHaveState` / `origin` patch, deleted nested `spawnErr` second-order compensation, unified `busyAliases` + `busyGroups` + `activeHelperAdds` into one `reservations` map, removed `restoreIfActive` and test-only root exports, restricted `board.jsonl` repair strictly to unterminated EOF lines, and shared one deep-frozen event snapshot per `emit()`.
- **4-Model Live Dogfooding Swarm Review (`@kimi`, `@glm`, `@claude`, `@astra`) & AGY Verbatim Alignment Pass**:
  - Fixed nested `share` worktree `source_repo` resolution in `WorktreeManager.resolveGitRepo` (stable main repo root while keeping `baseRefCwd` on the linked checkout) + standard and bare nested worktree tests.
  - Guarded TeamLeader plugin MCP delegates with `team.assertOpen()` during dissolve.
  - Deleted `suppressRequestedCompletion`, `ordinary` boolean, and dead `composeLaunchDraft` export; renamed `hasActiveTurn()` -> `isBusy()`; made `DispatcherLifecycleOptions.onStop` required; fixed Pi runtime `dreamux-` MCP prefix collision.
  - Aligned `@excitedjs/dreamux-plugin-swarm` verbatim with AGY built-in Swarm across `skills/swarm/SKILL.md`, MCP tool/parameter descriptions, worker prompts, cross-channel `@mention` semantics, worker default post channel, `read_board(channel="*")`, `{ messages, head }` + `read_board(status=true)` Markdown table + `swarm(action="status")` schema, full-body wakeup delivery (4,000-char cap + automatic `readSeq` advancement), single-lock `[done]`-epoch `StallWatchdog` skipping Core-`closed` members, and derived group membership without persisted `state.groups`.

## Architecture Audit Follow-up

The [operator decision](requirement.md#operator-decision-after-the-architecture-audit)
removes Swarm runtime replacement and its sole dependency on Core's idle-only
close option. The audit fixes cover:

- A2. Invalid explicit runtimes are rejected before worker creation. Sharded
  assignments precede replies, preserve successful shards through partial
  failures, and start read cursors at the assignment without duplicate doorbells.
- A3. Replies can cross channels. Subscribing resets the channel cursor to the
  current head, archived channels are skipped for default posts and helper
  inheritance, and vanished Core members are ineligible for stall alerts.
- A4. The integration test exercises `kill` through real managed worktrees and
  verifies clean deletion and dirty retention, including the checkout path.
  MCP annotations reflect the close operation and durable read cursors.
- A5. An explicit linked checkout uses the main repository's setup config and
  `DREAMUX_SOURCE_REPO`, while resolving `base_ref` in the linked checkout.
- Re-review hardening: removed top-level `allOf` from Swarm's `inputSchema` and
  rejected top-level `anyOf`/`oneOf`/`allOf` across all MCP catalogs in
  `validateMcpToolCatalog`; converged `/stop` on queued `refreshLaunch` to
  `{ status: 'interrupted' }` with `turn.interrupted` / `turn.ended('interrupted')`
  and recovered half-activated Swarm teams on the next ordinary leader input;
  removed pre-release alpha fallback loaders in `store.ts`/`plan.ts` in favor
  of 0.x fail-loud validation; skipped self-authored and `[stall]` posts when
  bundling doorbell unread ranges.
- A worktree-manager test provides distinct setup files in both checkouts.
  The final runtime selection contract uses `teammate.get_capabilities` for
  discovery, requires `add.agent_runtime`, and removes the Swarm runtime
  enumeration action.
- A6. Swarm shares the roster snapshot and relies on MCP action scoping for plan
  management. Core shares launch-refresh typing, the unavailable result, and
  worktree-path parsing, and simplifies turn tracking while preserving the
  non-blocking inbound contract.

- Feishu launch-refresh regression. The Core integration test emits an
  interrupted turn end and publishes terminal status during the old runtime's
  stop. The channel sees only the replacement runtime's completed turn end.

## Automated Verification Gates Before the Audit Follow-up

- `node common/scripts/install-run-rush.js build`: passed across all 13 monorepo packages.
- `node common/scripts/install-run-rush.js lint`: passed across all 13 monorepo packages (ESLint including 700-line cap & no-sync-IO, Prettier, `.dependency-cruiser.cjs`, `knip`, and `withProviderImportBoundary` proving `@excitedjs/dreamux-plugin-swarm` compiles strictly against `@excitedjs/dreamux-types`).
- `node common/scripts/install-run-rush.js typecheck:tests`: passed across all 13 monorepo packages.
- `DREAMUX_SKIP_LIVE_CODEX=1 node common/scripts/install-run-rush.js test`: passed across all 13 monorepo packages, including new suites:
  - `packages/dreamux/tests/plugin-platform-extensions.test.ts`
  - `packages/dreamux/tests/external-swarm-plugin.test.ts`
  - `packages/plugins/swarm/tests/swarm-plugin.test.ts`
- `node .agents/scripts/check.mjs`: passed.
- `node common/scripts/install-run-rush.js change -v --target-branch origin/next`: passed.

## Finalization regression coverage

- `packages/plugins/swarm/tests/swarm-plugin.test.ts` exercises all five
  activation origins, required runtime selection, worker tool isolation,
  rejected launch rollback, and idempotent kill. The board cases cover
  contiguous delivery, oversized wakeups, gap-preserving reads, lexical
  mentions, numbered group precedence, and unsubscribed channels, including
  repeated cross-channel wakeups with no cursor. The
  watchdog cases exercise directed posts, cross-channel replies, escalation
  after cooldown, and all-idle fallback. The plan cases verify full
  replacement, write-only events, field validation, and rejecting an alpha
  file.
- `packages/dreamux/tests/external-swarm-plugin.test.ts` uses real Core
  owners with a controlled runtime and real Git worktrees. It exercises a
  Channel Team submission, Dispatcher Team create and send, ordinary
  member MCP, the Team cron timer, and the plugin submission port. It
  closes the Dispatcher and starts a fresh one, observes a Team rebuild,
  and verifies watchdog and explicit mention wakeups. It also checks the
  response from a non-forced Team dissolve after Swarm kill retains a
  dirty shared worktree. It verifies an interrupted first activation
  preserves the accepted launch options for the next turn and a numbered
  group stops worktree borrowers before the owner removes the checkout.

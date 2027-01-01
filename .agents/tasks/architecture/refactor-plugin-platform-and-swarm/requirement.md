# Requirement

## Initial request

- Following a post-merge independent architectural review and adversarial source verification of PR #529 (`next` after PR #529 merged), perform a full architectural redesign and refactor across `@excitedjs/dreamux-types`, `@excitedjs/eslint-config`, `@excitedjs/dreamux`, `@excitedjs/feishu-channel`, and `@excitedjs/dreamux-plugin-swarm`, delivered as a PR targeting `next`.
- Eliminate every verified architectural degradation, concurrency/lifecycle bug, prototype-key vulnerability, unbounded memory/scan path, and Whitepaper §6 / R57 max-lines gate-ducking violation introduced by PR #529 under one strict product invariant: **preserve all user-visible product behavior**.

## Scope

1. **Public contracts & static import guardrails** (`@excitedjs/dreamux-types`, `@excitedjs/eslint-config`):
   - Place neutral MCP tool types (`McpToolAnnotations`, `McpToolIcon`, `McpToolDescriptor`, unified `McpToolResult`) in their own neutral module (`packages/dreamux-types/src/mcp.ts`) without breaking `ChannelMcpToolOutcome` (`value` key) or external Channel providers.
   - Add neutral optional `readonly continues?: boolean` on `TeammateActivityEvent` (`packages/dreamux-types/src/teammate.ts`) so Core can mark a `turn.ended` activity whose Agent already has queued follow-up work (for example a pending launch refresh, or future `/new` and `/clear` session resets).
   - Remove zero-caller speculative fields (`TeamLeaderInputContext.{appendInstructions, source}`) while keeping the 5-value `TeamLeaderInputOrigin` (`'channel' | 'dispatcher' | 'member' | 'cron' | 'plugin'`) and `admin_socket -> 'dispatcher'` mapping.
   - Add `@excitedjs/dreamux-plugin-swarm` and `@excitedjs/dreamux-plugin-swarm/*` to `PROVIDER_PACKAGES_BAN` in `packages/eslint-config/index.js`.
2. **Core plugin platform & Team lifecycle** (`@excitedjs/dreamux`):
   - Split launch-draft composition and MCP validation out of `src/plugin/hooks.ts` into `src/plugin/launch-draft.ts`, enforce strict boolean validation on `refreshLaunch`, and invoke `LaunchDraft.onAccepted` only after launch options commit (still firing when an unreadable Core/identity required skill root degrades only `skillSources` while the tap's `instructions`/`mcpServers` merged, and never firing when launch refresh or Team rebuild fails).
   - Align `dispatcher.hooks.team` with post-record commitment in `TeamService.createNew` and post-recovery commitment in `TeamService.rebuild`, ensuring every Team handed to plugins either lives until normal close/stop or settles `team.closed` on post-handoff failure (resolving `TeamClosedFact` on durable close and `null` via `retireUnclosed()` on non-durable discard without fabricating `closed_at`).
   - Re-check `this.assertOpen()` after `await runLeaderInputHook(...)` in `TeamService.submitInput` so a force dissolve starting while `leaderInput` is suspended rejects with `TeamClosedError` before display projection or runtime submission.
   - Restore R57 / Whitepaper §6 module hygiene in `service/team/` by folding back single-caller closure-bag helpers (`prepareTeamLeaderCompletion`, `buildTeamLeaderAgent`, `submitTeamLeaderFromPlugin`) and giving Team worktree and roster state genuine collaborator-owned modules (`worktree.ts`, `roster.ts`) with zero closure bags.
   - Remove constant-literal `origin` parameters from scope-neutral `service/scheduler/index.ts` and `service/agent/member-mcp.ts` by binding `'cron'` and `'member'` at `TeamService`'s constructor edges.
   - Validate adapted plugin MCP results through `assertDelegateResult` inside `service/mcp/plugin-delegates.ts` so every malformed envelope throws inside `McpLeaseRegistry.invoke` and logs stack traces, and pass `SyncHook<[]>` directly to `DispatcherLifecycle`.
3. **Core Agent launch refresh, completion routing & Channel display** (`@excitedjs/dreamux`, `@excitedjs/feishu-channel`):
   - Extract `LaunchRefreshGate` into `service/agent/launch-refresh.ts` and outgoing completion delivery tracking into `service/agent/completion-reporter.ts`; move `prepareCompletionSubmission` into `service/agent/completion-renderer.ts` and `unsupportedPreparedCompletion` into `service/completion-router/index.ts`, restoring `turn.ts`, `submission.ts`, `admission.ts`, and `service.ts` rationale comments.
   - Eliminate all verified launch-refresh concurrency bugs: concurrent double `runtime.stop()` racing `prepareLaunch()`, Turn-1 `turn.ended` prematurely closing Feishu COT Card 2 during `waitIdle()` while preserving native Turn-1 failure reasons (via `TeammateActivityEvent.continues` + `FeishuCotAdapter.finishCard`), permanent drops of concurrent member completions during launch refresh, uncoalesced back-to-back refresh double-recycles, `interrupt()` thrown-error / concurrent-`/stop` / idle-settlement races, `AgentService.isBusy()` / `TeamService.leaderBusy()` blind windows, `activeOnly: true` mid-close throws, and `leaderInput` running before `assertOpen()` / `AdmissionLedger` deduplication.
   - Keep `teammateLaunch` behavior on locked Workflow TeamMates (`createLocked`) unchanged from PR #529: Core attaches accepted plugin `mcpServers` alongside `instructions` and `skillSources`, while Swarm itself excludes Workflow agents via `swarm.json`.
4. **External Swarm plugin** (`@excitedjs/dreamux-plugin-swarm`):
   - Decompose the tangled 10-file layout (deleting `kill.ts`, `SwarmBoardContext`, and `SwarmLifecycleContext`) into a strict acyclic 11-module DAG (`types`, `mentions`, `plan`, `store`, `channels`, `roster`, `board`, `watchdog`, `coordinator`, `mcp`, `index`) with zero closure-callback bags.
   - Fix all verified defects: `advanceReadCursors` wedging behind self-authored or `[stall]` posts; `@constructor`/`#constructor` prototype-key lookups crashing doorbells and disabling `StallWatchdog`; doorbell `sourceId` polluting Core's global `AdmissionLedger`; `addWorkers` destructive `finally` rollback, phantom pre-`onCreated` assignment posts, concurrent `channel archive` races during async `spawn`, lost `board.posted` on `saveState()` failure, `ambiguous` member retention reporting, concurrent group-prefix races, and all-fail unexpected errors wrapped in `SwarmDomainError`; unbounded in-memory board cache / unbounded cold-stream arrays and 30-second full-state clones; `stopped`/`waiting` status drift on crash/Core-closed members and Core-closed borrower kill deadlock; recursive helper `[done]` prompt routing; and blanket MCP error catching plus missing nested schema descriptions / runtime `workspace` validation.
5. **Tests, KB, maintenance docs, and changelogs**:
   - Close PR #529 test defects and coverage gaps (`dispatcher.hooks.launch` MCP injection, real `loadPlugins`/`startPlugins`/`doctor` Swarm loading, `channel_op: 'list'`, `add` brief non-doorbell mentions, fixed error-swallowing `.catch()` in `plugin-platform-extensions.test.ts`, targeted `plan.json` error assertion, dead scratch `mkdir` removal, plus regression tests for every fixed Core, Feishu COT, and Swarm bug).
   - Synchronize all affected `.agents/domains/` pages, `.agents/product/README.md`, `.agents/glossary.md`, package `CLAUDE.md` files, `packages/dreamux-types/README.md`, `dreamux-maintenance`, and `common/changes/`.

## Non-goals

- Changing any user-visible Swarm command surface, MCP tool names, on-disk `v1` schemas (`swarm.json`, `board.jsonl`, `plan.json`), or operator configuration format.
- Adding a new `Team.ready` hook/promise to `@excitedjs/dreamux-types`.
- Changing `ChannelMcpToolOutcome`'s `value` field.
- Blocking future plugins from injecting MCP servers into locked Workflow agents in Core.
- Introducing Swarm-specific concepts, paths, or special cases into `@excitedjs/dreamux-types` or `@excitedjs/dreamux`.

## Behavior Preservation Checklist (Locked Acceptance Invariants)

Every slice must preserve all user-visible behaviors cataloged in [`.agents/product/README.md`](/.agents/product/README.md), [external-swarm-plugin requirement](/.agents/tasks/architecture/external-swarm-plugin/requirement.md), and `packages/plugins/swarm/skills/swarm/SKILL.md`:

1. **Persisted-active Swarm & `/stop` refresh recovery**:
   - `/stop` (`team.interruptLeader()`) while a refresh is *composing launch options* or *tearing down the live runtime* resolves `{ status: 'interrupted' }`, settles the queued refresh submission as `{ status: 'stopped' }`, never emits `turn.ended('failed')`, emits `turn.interrupted` + `turn.ended('interrupted')` on idle compose/teardown cancellation (unless a retiring turn already closed the stream naturally), and retains committed launch options for the next runtime start while preserving `session_id`.
   - After `/stop` interrupts an activation turn during teardown, the next ordinary follow-up (without repeating `swarm it`) launches Gen 2 with Swarm skill & MCP server active and the same `session_id`, and a subsequent `swarm it` does not spawn a third runtime.
   - If `swarm.json` is already persisted `active: true` while `!leaderInjected` (for example `/stop` canceled refresh during compose before `handleLeaderLaunch` committed), the next authorized message without repeating `swarm it` still requests `refreshLaunch = true`.
2. **Trusted 5-value `TeamLeaderInputOrigin` (B3 option b)**:
   - Origins remain strictly `'channel' | 'dispatcher' | 'member' | 'cron' | 'plugin'`, with `admin_socket` commands mapped to `'dispatcher'`.
   - Swarm activates only on `'channel'` and `'dispatcher'` origins; `'member'`, `'cron'`, and `'plugin'` never activate Swarm.
3. **Channel MCP outcome compatibility**:
   - `ChannelMcpToolOutcome` keeps `{ ok: true, value, text? } | { ok: false, message }` untouched so built-in Feishu (`settleJsonInvoke`) and external Channel providers stay source- and runtime-compatible.
4. **Locked Workflow TeamMates under `teammateLaunch`**:
   - `dispatcher.hooks.teammateLaunch` runs during `TeammateCollection.createLocked` with the same PR #529 behavior: Core attaches plugin `instructions`, `skillSources`, and `mcpServers` (without built-in member `teammate` MCP), R73 shutdown-during-construction hooks remain intact, and Swarm excludes Workflow agents itself via `swarm.json`.
5. **Non-blocking inbound (#63) & direct-`stop()` launch-refresh display**:
   - Ordinary non-refresh TeamLeader inputs arriving during a normal active turn (no refresh) remain 100% non-blocking without head-of-line blocking; concurrent ordinary inputs and TeamMate completions arriving during a launch-refresh swap wait on `swap` and join Gen 2 rather than entering dying Gen 1.
   - Gen 1 `turn.ended` emitted while a refresh is queued/composing is still projected with `continues: true` (preserving native failure `reason` rendering in verbose mode) while Feishu COT keeps the open card alive for Gen 2 completion or failure.
6. **Atomic per-tap launch draft isolation & member channel suppression**:
   - A failing tap, skill-root violation, reserved/duplicate MCP name collision, or top-level `anyOf`/`oneOf`/`allOf` `inputSchema` drops that tap's `instructions`, `skillSources`, `mcpServers`, and `onAccepted` together; when a Core/identity required skill root is unreadable, only plugin `skillSources` degrade while merged `instructions`/`mcpServers` still invoke `onAccepted` on commit.
   - `suppressDefaultMemberChannel = true` suppresses built-in member `teammate` MCP, owner-messaging prompt sentence, and both native and requested completion pushbacks across initial spawn and post-restart reopen without changing `identity.json`.
7. **Linked-checkout managed worktrees (A5 Option A)**:
   - Explicit linked `repo.path` records the main repository root in `source_repo` and reads `.dreamux-worktree.json` / `DREAMUX_SOURCE_REPO` from that root while resolving `base_ref` in the linked checkout; reopen and cleanup succeed after linked-checkout deletion.
8. **External Swarm plugin product contract**:
   - Zero Swarm overhead on inactive Teams; case-insensitive word-boundary `swarm it` persists across Dispatcher restarts.
   - Explicit `add.agent_runtime` required and validated upfront against configured runtimes (`teammate.get_capabilities` for discovery; no `action: 'agent_runtimes'` or `'model'`).
   - Sharded `add` (`n`/`tasks[]`) publishes the assignment before worker replies, addresses only newly spawned shards (no doorbells for brief-cited `@mentions`), reports `{ added, failed, board_seq }` on partial starts, starts worker cursors at the assignment, and keeps fail-closed worker isolation even on `'swarm'` MCP name collision.
   - `read_board` returns `{ messages, head }` (and Markdown table when `status: true`), worker default view includes `#main`, subscriptions, own posts, and cross-channel mentions; `channel list` returns all channels to coordinator and workers; subscribe resets cursor to board head; unarchived default topic selection; contiguous unread range push `<= 4,000` chars with bounded recovery hint.
   - Single-write full-replacement `plan` (`{ version: 1, goal, tasks, threads, updatedAt }`), 0.x fail-loud loading on corrupted `swarm.json`/`plan.json`/committed `board.jsonl`, and crash-safe repair of unterminated EOF line only.
   - `kill` skips already-killed members, closes borrowers before `share` worktree owner in a group, rejects killing an owner with live external borrowers, and reports Core `{ worktree: { path, branch, cleanupState } }` without probing the filesystem.
   - Deterministic unreffed `StallWatchdog` with persisted `kind: 'stall'` dedupe/cooldown, worker-to-coordinator one-step escalation, P3 all-idle fallback, and main-channel coordinator `[done]` epoch reset.
   - `DreamuxPluginApis['swarm']` emits deep-frozen read-only `board.posted`, `member.updated`, and `plan.updated` snapshots.

## Constraints and invariants

- Zero Swarm-specific nouns, paths, or special cases in `@excitedjs/dreamux-types` or `@excitedjs/dreamux`.
- `@excitedjs/dreamux-plugin-swarm` depends only on `@excitedjs/dreamux-types` (never `@excitedjs/dreamux`).
- Every modified `packages/*/src/**` file stays well below the 700-code-line ESLint cap through genuine domain ownership (zero single-caller closure-bag exiles) and uses async IO only.
- `rush update`, `rush build`, `rush lint` (ESLint, Prettier, `.dependency-cruiser.cjs`, `knip`), `rush typecheck:tests`, `DREAMUX_SKIP_LIVE_CODEX=1 rush test`, `rush change --verify --target-branch origin/next --no-fetch`, `node .agents/scripts/check.mjs`, `gitleaks`, and `git diff --check` must all pass cleanly.

## Confirmed operator decisions

- **2026-12-30**: Authorized a full architectural redesign and defect-fix refactor of PR #529 across `@excitedjs/dreamux-types`, `@excitedjs/eslint-config`, `@excitedjs/dreamux`, and `@excitedjs/dreamux-plugin-swarm`, delivered as a PR targeting `next`, under the strict invariant that all user-visible product behavior is preserved.
- **2026-12-30 (PR #530 review #3 — locked Workflow plugin MCP)**: Swarm plugin must not inject into Workflow agents (handled by Swarm's own `swarm.json` member filtering), and Core must not block future plugins from injecting MCP servers into locked Workflow agents (`allowMcpServers` removed; PR #529 `createLocked` behavior preserved).
- **2026-12-30 (PR #530 review #8 — Option B1 `TeammateActivityEvent.continues`)**: Add neutral optional `readonly continues?: boolean` on `TeammateActivityEvent` to indicate Core already has queued follow-up work after `turn.ended` (preserving native `turn.ended` failure reasons while preventing Channels such as Feishu COT from closing the active display card prematurely; reusable for future `/new` and `/clear` session-reset flows).
- **2026-12-31 (First-principles COT, Core stream self-consistency, and process-local runtime IDs)**:
  - Opening a Feishu COT card *before* Core admits the input (`beginInboundSubmission` optimistic card open + `inbound.retire()`) is not a strict product requirement and is superseded by single-timeline opening on `teammate.input(sourceId)`: Feishu records `(sourceId, recipientKey) -> anchor` before invoking Core and switches anchor / opens the receipt card only when Core publishes `teammate.input(sourceId)` (so refused, closed, or duplicate submissions never open ghost cards or disturb open cards).
  - Feishu COT retains stateless `opaqueDisplayId(kind, nativeId)` derivation (no self-invented `fc-1` mapping table and no `segmentSeq` hack); runtimes whose streaming protocols lack native message/turn/compaction IDs (`pi`, `unagent`, `antigravity` ACP) fulfill `activity.ts`'s process-local live display ID contract using per-instance unique prefixes.
  - Core stays neutral and COT-unaware: `AgentService` guarantees its own `teammate.input -> turn.ended` event stream is self-consistent (`announcedQueuedWork` starting at `projectInput`, synchronous handoff to `TurnTracker`, synchronous cancellation on `/stop` refresh interrupt).
- **2026-12-31 (Direct-`stop()` mid-turn `refreshLaunch`)**:
  - Mid-turn `refreshLaunch` directly stops the live runtime (`recycleForLaunchRefresh()` -> `runtime.stop()`, settling active turns as `stopped` while preserving `session_id`) rather than passively waiting on `waitIdle()` or issuing `interrupt()` first; concurrent ordinary inputs and TeamMate completions arriving during the refresh swap wait on `swap` and join Gen 2, while ordinary inputs during normal active turns without refresh remain 100% non-blocking (#63).

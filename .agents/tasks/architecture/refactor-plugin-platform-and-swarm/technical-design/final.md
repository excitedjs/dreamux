# Final Technical Design: Refactor Plugin Platform & External Swarm Plugin Architecture

Synthesized from the three domain architecture proposals, verified by independent adversarial design audit, and updated for PR #530 review fixes and operator rulings against the [Behavior Preservation Checklist](../requirement.md#behavior-preservation-checklist-locked-acceptance-invariants) and [Engineering Whitepaper](/.agents/skills/engineering-whitepaper/SKILL.md).

## 1. Public Contracts & Import Guardrails (`@excitedjs/dreamux-types`, `@excitedjs/eslint-config`)

1. **Neutral MCP contract (`packages/dreamux-types/src/mcp.ts`)**:
   - Extract `McpToolAnnotations`, `McpToolIcon`, `McpToolDescriptor`, and unified `McpToolResult` into `src/mcp.ts` and re-export from `src/index.ts`:
     ```ts
     export type McpToolResult =
       | {
           readonly ok: true;
           readonly value: Readonly<Record<string, JsonValue>>;
           readonly text?: string;
         }
       | { readonly ok: false; readonly message: string };
     ```
   - `src/channel.ts` imports those four types from `./mcp.js` and keeps backwards-compatible aliases `ChannelMcpToolAnnotations`, `ChannelMcpToolIcon`, `ChannelMcpToolDescriptor`, and `export type ChannelMcpToolOutcome = McpToolResult` — leaving `feishu-channel`, `settleJsonInvoke`, and external Channel providers unchanged.
   - `src/plugin.ts` imports `McpToolDescriptor` and `McpToolResult` from `./mcp.js`, deletes duplicate `PluginMcpToolResult`, and types `PluginMcpTool.execute(...): Promise<McpToolResult>`.
2. **Neutral turn-continuation hint (`packages/dreamux-types/src/teammate.ts`)**:
   - Add `readonly continues?: boolean` to `TeammateActivityEvent`. When `true` on a `turn.ended` activity, Core already has queued follow-up work for the Agent (for example, a pending launch refresh or future `/new` / `/clear` session reset), so display layers render any failure `reason` and clear open tool calls while keeping the active turn surface open for the continuation turn.
3. **Converged `TeamLeaderInputContext` & `Team` (`packages/dreamux-types/src/plugin.ts`)**:
   - Delete zero-caller `appendInstructions: string[]` and `source: string`:
     ```ts
     export interface TeamLeaderInputContext {
       readonly origin: TeamLeaderInputOrigin;
       readonly text: string;
       refreshLaunch: boolean;
     }
     ```
   - Keep the 5-value `TeamLeaderInputOrigin` (`'channel' | 'dispatcher' | 'member' | 'cron' | 'plugin'`).
   - Do **not** add `Team.ready` (rejected as unpaid public surface that would hang on lazy rebuilds and break synchronous `onAccepted` watchdog startup).
   - Update JSDoc on `Dispatcher.hooks.team` (post-commit guarantee), `Team.hooks.leaderInput` (submitted inputs only, excluding automatic completion pushbacks), `LaunchDraft.onAccepted` (post-commit guarantee, still firing when an unreadable Core/identity required skill root degrades only `skillSources`), and `TeamPluginMessageInput.attrs` (`SAFE_TAG_NAME` key constraint).
4. **ESLint import boundary (`packages/eslint-config/index.js`)**:
   - Add `'@excitedjs/dreamux-plugin-swarm'` and `'@excitedjs/dreamux-plugin-swarm/*'` to `PROVIDER_PACKAGES_BAN` so `packages/dreamux/src/**` can never import the devDependency Swarm package.

## 2. Core Plugin Foundation & Team Lifecycle (`packages/dreamux/src/`)

### 2.1 Splitting `src/plugin/` (`hooks.ts` & `launch-draft.ts`)

- **`src/plugin/hooks.ts`** (290 code LOC): `AsyncLocalStorage` owner tracking (`runAsPlugin`, `asOwner`, `tapOwners`), `invoke`, `guardPluginInterceptors`, `install`, `reportSkipped`, consolidated `installRuntimeHook` (removing 4x repeated interceptor-guard boilerplate), `isolatedTaps`, `loadPhaseTaps`, `waterfallTaps`, `leaderInputTaps`, and `runLeaderInputHook`.
  - `leaderInputTaps` removes `appendInstructions`/`source` and enforces strict boolean `sub.refreshLaunch` (non-boolean throws and is isolated/logged per tap).
- **`src/plugin/launch-draft.ts`** (~400 code LOC, acyclic import from `./hooks.js`, zero re-exports): `validatePluginMcpServers`, `LaunchComposition`, `ComposedLaunchDraft<D>` (`Omit<D, 'onAccepted'> & { commitAccepted(): void }`), `launchDraftTaps`, `composeLaunchDraft`, `composeTeamLeaderLaunchDraft`, and `composeTeammateLaunchDraft`.
  - **Deferred post-commit `onAccepted`**: `LaunchComposition.accept()` queues `{ label, fn }` instead of firing mid-hook; when a Core/identity required skill root is unreadable, plugin `skillSources` degrade while merged `instructions`/`mcpServers` still queue `onAccepted` (preventing half-merged plugin state and Swarm refresh loops). `commitAccepted()` is idempotent one-shot and runs only after launch options actually commit (`DispatcherAgent.build`, `TeammateCollection` post-`selfCloseIfClosing`, `TeamService.buildLeader`, and `AgentService.performLaunchRefresh` after `recycleForLaunchRefresh` returns `'applied'`).
  - `composeTeammateLaunchDraft` takes `{ readonly reservedMcpServerNames: readonly string[] }` without an `allowMcpServers` block (per operator ruling #3, Core does not block plugin MCP servers on locked Workflow TeamMates).

### 2.2 Honest `dispatcher.hooks.team` & Curing `service/team/` (R57 / Whitepaper §6)

- **`TeamService.createNew` & `abandonCreated`**:
  - Run `optionalLifecycleText`, `deps.names.allocate`, and `deps.record.create` **before** firing `dispatcher.hooks.team`. A name-taken `published === null` returns `null` with zero plugin handoffs.
  - Once `published !== null`, publish Team state, fire `dispatcher.hooks.team.call(service, { origin: 'create' })`, and build the leader.
  - Narrow internal `TeamService.closed` to `Promise<TeamClosedFact | null>` (keeping public `Team.closed: Promise<unknown>` unchanged): resolve `teamClosedFact(record)` ONLY when `record.status === 'closed'` (durable `dissolve` and durable `abandonCreated`), and resolve `null` via `retireUnclosed()` when discarding an unclosed instance after failed `abandonCreated` closed-record write or failed `rebuild` leader construction (never fabricating `closed_at: Date.now()`).
- **`TeamService.rebuild`**:
  - Run `roster.seedMembers()`, `openTeamLeader(...)`, and `workflowService.recover()` (verified leader-independent) **before** firing `dispatcher.hooks.team` and `buildLeader`.
  - Wrap leader creation/build in `try { ... } catch (error) { service.retireUnclosed(); throw error; }`, guaranteeing every Team handed to plugins either lives until normal close/stop or settles `team.closed`.
- **`TeamService.submitInput` post-await `assertOpen()`**:
  - Inside `launchRefresh.shouldRefresh()`, call `this.assertOpen()` both **before** and **immediately after** `await runLeaderInputHook(...)` so a force dissolve starting while `leaderInput` is suspended rejects with `TeamClosedError` before `projectInput` or runtime submission.
- **Removing R57 single-caller closure bags**:
  - Delete `prepareTeamLeaderCompletion` and `buildTeamLeaderAgent` from `service/team/leader.ts` and `submitTeamLeaderFromPlugin` / `prepareLeaderInputForPlugins` from `service/team/plugin-port.ts`, folding them directly back into `TeamService`.
  - Introduce two zero-closure collaborator-owned classes in `service/team/` (service tier in `.dependency-cruiser.cjs`):
    - **`service/team/worktree.ts`** (replacing `worktree-cleanup.ts`): `TeamWorktree` holding `{ teamId, record, worktrees, members }`, owning `creating`, `isMaterializing`, `materialize()`, `cancelMaterialize()`, `assertCleanForDissolve()`, and `reclaimAll(force)` plus `closedTeamRecordPatch` / `settleTeamWorktreeCleanup`.
    - **`service/team/roster.ts`**: `TeamRoster` holding `{ record, coreEvents, teammates }`, subscribing to `teammates.events.on('state', ...)` in its constructor (R71) and owning `entries`, `observeLeader()`, `seedMembers()`, `remember()`, `publish()`, and `publishTeamState()`.
  - `TeamService.leaderBusy()` returns `this.worktree.isMaterializing || (this.leader_?.isBusy() ?? false)`.
  - `TeamService` binds `'cron'` and `'member'` at its own `SchedulerService` and `TeammateCollection` constructor edges, allowing `service/scheduler/index.ts` and `service/agent/member-mcp.ts` to drop their constant literal `origin` parameters.
- **Dispatcher & MCP delegate hygiene**:
  - `DispatcherLifecycleOptions` takes `stopHook: SyncHook<[]>` directly instead of a closure `onStop: () => void`.
  - `service/mcp/plugin-delegates.ts` validates the adapted result with `assertDelegateResult(mapped, call.name)` from `./projection.js` inside `McpLeaseRegistry.invoke`'s catch boundary (catching missing/null/array `value`, non-string `text`, and missing/empty/non-string `message` with full server-side stack logging) and maps `outcome.value -> structured`.

## 3. Core Agent Launch Refresh, Module Cleanup & Channel Display (`packages/dreamux/src/service/agent/`, `packages/channel/feishu-channel/`)

### 3.1 Cohesive Module Split (Curing `agent/service.ts` 699/700)

- **`service/agent/launch-refresh.ts`** (new, service tier, 273 code LOC): Sole owner of `LaunchRefreshGate(runtimeGeneration)` (zero `TurnTracker` dependency; local `raceWithAbort`), refresh coalescing, direct-`stop()` swap via `recycleForLaunchRefresh` (holding `swap` so concurrent completions/inputs join Gen 2 while normal non-refresh turns stay 100% non-blocking per #63), `/stop` cancellation (`onCancelByInterrupt` used strictly by `interrupt()`, `performSwap(signal, stopSignal)` aborting cleanly before `recycleForLaunchRefresh()` when `/stop` arrives during `compose()`, and `runInterruptibleRefresh`'s `finally` as the sole normal `pendingTokens` removal), and swap-to-start handoff (with `PreparedLaunchRefresh`, `LaunchRefreshHook`, and `SubmitInputOptions` in `service-types.ts`).
- **`service/agent/display-stream.ts`** (new, service tier, 106 code LOC, registered in `.dependency-cruiser.cjs` `service-agent-service`): Cohesive stateful owner `AgentDisplayStream` constructed with plain collaborators `(projection, state, role, log)` (zero closure bags), owning `announcedQueuedWork`, `terminalEndSeq`, and all display projection (`announceInput`, `hasQueuedWork`, `clearQueuedWork`, `currentTerminalEndSeq`, `projectRuntimeActivity`, `projectFailedEnd`, `projectCompletedEnd`, `projectInterruptedEnd`). Relieves `service/agent/service.ts` down to **644** code LOC.
- **`service/agent/completion-reporter.ts`** (new, service tier, 47 code LOC): Cohesive owner of one entity's outgoing completion delivery tracking (`InFlightWork`, first-failure retention, `report()`, `converge()`), constructed with plain immutable args `(policy, source, role)`.
- **`service/agent/turn.ts`** (156 code LOC): Restored strictly to `Turn`, `TurnAdmission`, `TurnOutcome`, `EntityTurn`, `TurnTracker` (`hasUnsettled()`, `hasInFlightAdmissions()`, `submit()`, `drainAdmissions()`, `convergeRetained()`), and `asError` (deleted unused `waitIdle()` and `waitInFlightAdmissions()`).
- **`service/agent/submission.ts`**: Restored to 100% source-agnostic envelope rendering; `prepareCompletionSubmission` moves to `service/agent/completion-renderer.ts`.
- **`service/agent/admission.ts`**: Restored strictly to `AdmissionLedger` + `TurnAdmission` mappers; `unsupportedPreparedCompletion` moves to `service/completion-router/index.ts` (shared by `AgentService` and `TeamService`).
- **`service/agent/launch-options.ts`**: Runs `composeTeammateLaunchDraft` with `reservedMcpServerNames: ordinary ? [TEAMMATE_MCP_SERVER_NAME] : []`, attaches `pluginMcpDelegates` for both ordinary and locked Workflow TeamMates (preserving PR #529 behavior per operator ruling #3 while keeping built-in `teammate` absent on `createLocked`), and returns `{ options, commitAccepted }`.
- **`service/agent/index.ts`**: Wraps `onCreated` + `teammateOptions` + `unbuilt.build` in `createFreshEntity` with `unbuilt.close` on throw; invokes `commitAccepted()` only after `publish` + `selfCloseIfClosing` succeed; returns `{ teammate, status: 'stopped' }` synchronously in `sendAdmitted` when `activeOnly === true && !resolved.isActive()`.

### 3.2 Cross-Slice Launch Refresh Handshake, Core Stream Self-Consistency, Single-Timeline Feishu COT & Process-Local Runtime IDs

- **Locked interface (`service/agent/service-types.ts`)**:
  ```ts
  export interface PreparedLaunchRefresh {
    readonly options: TeammateLaunchOptions;
    readonly commitAccepted: () => void;
  }
  export interface LaunchRefreshHook {
    shouldRefresh(): Promise<boolean>;
    compose(): Promise<PreparedLaunchRefresh | null>;
  }
  export interface SubmitInputOptions {
    readonly launchRefresh?: LaunchRefreshHook;
  }
  ```
- **Post-`AdmissionLedger` `leaderInput`**: `AgentService.submitAdmitted` invokes `launchRefresh.shouldRefresh()` inside `this.admissions.admit(this.ledgerKey, input.sourceId, ...)` and before `projectInput(input)`. Duplicate `sourceId` deliveries and closing Teams (checked both before and after `runLeaderInputHook`) never leak into `projectInput` or runtime submission.
- **Direct-`stop()` refresh & zero concurrent double `runtime.stop()` (2026-12-31 Operator Ruling)**: `LaunchRefreshGate(runtimeGeneration)` acquires `this.swap` for the brief refresh window, drains `preSubmit`, checks happens-before coalescing (`lastCompletedPrepareId > observedPrepareId`), and immediately runs `performSwap(signal, stopSignal)` (`compose()` -> `recycleForLaunchRefresh()` which clears `eventLease` and directly calls `Gen1.stop()`, settling active Gen-1 turns as `{ kind: 'stopped' }` while preserving `session_id` -> `commitAccepted()`) without passively waiting on `waitIdle()` or issuing `interrupt()` first. Normal active turns with no refresh keep `this.swap === null` and stay 100% non-blocking (#63); concurrent ordinary inputs and TeamMate completions arriving during the refresh swap wait on `this.swap` and land on Gen 2. `RuntimeGeneration` adds an instance-level `stopping: { runtime, task } | null` fence so `stopOwnedRuntime` joins an in-flight stop on the same runtime instead of calling `runtime.stop()` twice. `recycleForLaunchRefresh(next, stopSignal)` captures `stopGeneration`, loops `while (this.starting !== null)`, rechecks `stopGeneration` and `stopSignal.aborted` before and after `retireRuntimeForReplacement`, and returns `'applied' | 'aborted'`. `performSwap(signal, stopSignal)` checks `signal.aborted || !isActive()` both before and immediately after `await compose()` (so `/stop` during `compose()` aborts cleanly before `recycleForLaunchRefresh()`, preserving Gen 1's `eventLease` and never firing `commitAccepted()`), while once `recycleForLaunchRefresh()` begins teardown completes under `stopSignal` (never calling `commitAccepted()` on host stop, close, or `RuntimeTerminationUnproven`, and setting `phase = 'closing'` on `RuntimeTerminationUnproven` only when `hostStop === null`).
- **Core self-consistent `teammate.input -> turn.ended` stream (Operator Rulings #8 Option B1 & 2026-12-31)**:
  - `AgentDisplayStream` (`service/agent/display-stream.ts`, COT-unaware and neutral across all consumers) owns `announcedQueuedWork = new Set<object>()` and `terminalEndSeq`: `announceInput(input)` registers a token right after `projectInput(input)` and returns an idempotent `leaveQueued()` disposer passed as both `onHandedOff` (invoked synchronously right before `submitRuntimeTurn(...)` so ownership transfers atomically to `TurnTracker.inFlightAdmissions` and a fast synchronous turn never self-continues) and `onCancelByInterrupt` (invoked synchronously by `LaunchRefreshGate.interrupt()` before calling `runtime.interrupt()`, so Turn A's `turn.ended('interrupted')` is never tagged `continues: true`).
  - `convergeRuntimeWork()` calls `this.display.clearQueuedWork()` synchronously alongside `this.refreshGate.abortForStop()` before `stopRuntime()`, covering all waiters (refresh, post-swap, `ensureRuntimeStarted`, `state.update({ intent })`) so host stop / close never tags teardown `turn.ended('interrupted')` with `continues: true`.
  - `AgentService.interrupt()` captures `endSeqBefore = this.display.currentTerminalEndSeq()` and invokes `this.display.projectInterruptedEnd()` inside `onCanceledIdleRefresh` only when `this.display.currentTerminalEndSeq() === endSeqBefore`, preventing a phantom second `turn.interrupted` card when an active turn completes naturally during `/stop`.
  - `ConversationProjection.projectActivity(agent, activity, options?: { readonly continues?: boolean })` attaches `continues: true` onto `TeammateActivityEvent` when requested.
  - `AgentDisplayStream.projectRuntimeActivity` (for native `turn.ended`, including `status: 'failed'` + `reason`) and `projectInterruptedEnd` tag `{ continues: true }` while `hasQueuedWork()` is true; `projectFailedEnd` tags `{ continues: true }` while `hasQueuedWork() || turns.hasInFlightAdmissions()` is true so an earlier running `retainedTurns` never suppresses a failed follow-up's error while sibling pre-ACK admissions keep the display surface open.
  - When a submission settles as `appended` with no unsettled turn and no queued announced work (`!this.turns.hasUnsettled() && !this.display.hasQueuedWork()`, e.g. Pi returning `disposition: 'handled'` after a launch refresh or on an idle runtime), `AgentService.submitAdmitted` calls `this.display.projectCompletedEnd()` so an opened or continued display surface never hangs without a terminal; busy `appended` follow-ups while a turn IS unsettled (or while another announced input is already queued) emit no premature `turn.ended`.
- **Single-timeline Feishu COT (`onInput(teammate.input)`) & stateless `opaqueDisplayId` (2026-12-31 Operator Ruling)**:
  - `FeishuInboundCorrelations` (`packages/channel/feishu-channel/src/cot/inbound-correlations.ts`) stores pending `{ recipientKey, anchor }` per `sourceId`, matches `(sourceId, recipientKey)` in `consume(...)`, and drops pending anchors for released routes via `dropForTarget(...)`.
  - `beginInboundSubmissionUnguarded` validates liveness/mode/leader-fence and registers `{ recipientKey, anchor }` without touching `states`, moving the anchor, or opening a card (`FeishuCotInboundSubmission.retire()` and `submitter.ts`'s `inbound?.retire()` call are deleted).
  - `onInput(teammate.input)` claims `(event.sourceId, recipientKey)`, re-checks live mode and leader fence, advances the anchor, opens the receipt card, and hides the already-visible user body — so refused, closed, or duplicate submissions never open ghost cards or disturb an open card.
  - `FeishuCotAdapter.finishCard` (`cot/adapter.ts`, 681 code LOC) closes any open reasoning parts (scheduling flush if `phase === 'writing'`), prints verbose `end.reason`, and clears `state.openCalls`, returning early when `event.continues === true` without detaching or closing the active card. Stateless `opaqueDisplayId(kind, nativeId)` is retained verbatim (no self-invented mapping table, no cross-generation `segmentSeq` wrapper).
- **Process-local unique synthetic live display IDs & Claude Code idle interrupt (`packages/agent-runtime/{pi,unagent,antigravity,claude-code}/`, `packages/dreamux-types/src/activity.ts`)**:
  - `NativeActivity.id` JSDoc clarifies that upstream native protocol IDs (including `tool.call` IDs) are expected to remain unique across runtime generations within the same live session, while synthetic live display IDs must be process-local unique across runtime instances.
  - `PiLiveActivity` (`pi/src/activity-live.ts`): per-instance `randomUUID().slice(0, 8)` prefix on `pi-<instance>-msg-<n>`, `pi-<instance>-turn-<n>`, and `pi-<instance>-compact-<n>`.
  - `UnagentLiveActivity` (`unagent/src/activity-live.ts`): per-instance prefix on `unagent-<instance>-msg-<n>` and fallback `unagent-<instance>-compact-<n>` when `turnId` is absent/empty (preserving native non-empty `turnId` verbatim).
  - `AcpActivity` (`antigravity/src/acp/activity.ts`): per-instance prefix on fallback `acp-<instance>-reasoning-<n>` and `acp-<instance>-message-<n>` when `messageId` is absent (preserving native `messageId` verbatim).
  - `ClaudeCodeControlRpc.interrupt()` (`claude-code/src/rpc.ts`): maps a no-op `control_response(success)` on an empty idle resident pipeline (`!hasActiveWork()` before/during the ask and no interrupted `result` observed) to `false` / `{ status: 'idle' }` (clearing `interruptRequested`), while preserving `{ status: 'interrupted' }` for active host turns and active main-session background turns.
- **Zero dropped concurrent member completions**: Inside `LaunchRefreshGate`'s swap task, when swap succeeds and the turn was not canceled, `deps.beginStart()` synchronously initiates `ensureRuntimeStarted(true)` (returning `Promise<AgentRuntime | null>` with unhandled-rejection guard attached) and enters `preSubmit` **before** clearing `this.swap = null`. `admitToRuntime` awaits `acquired.startPromise ?? this.ensureRuntimeStarted(wake)` once, and `AgentService.prepareCompletion` awaits `this.refreshGate.waitForSwap()` before `existingRuntimeAfterStart()`.
- **Sound happens-before coalescing, `interrupt()`, and `isBusy()`**:
  - Monotonic `(prepareCounter, lastCompletedPrepareId)` coalesces back-to-back refreshes queued behind an in-flight swap only when `lastCompletedPrepareId > observedPrepareId`.
  - `interruptSettlements = new WeakMap<AbortSignal, Promise<boolean>>()` resolves `outcome.status === 'interrupted'` (and `false` on throw), preventing concurrent `/stop` clobbering and ensuring thrown or idle `runtime.interrupt()` closes the display card via `projectFailedEnd`.
  - `AgentService.isBusy()` includes `this.refreshGate.isBusy()` (`pendingTokens.size > 0 || swap !== null || !preSubmit.idle`).

## 4. External Swarm Plugin Redesign (`packages/plugins/swarm/`)

### 4.1 Strict Acyclic Module DAG (11 Files, Zero Closure Bags, All <= 555 Code LOC)

| Layer | File | Sole Responsibility |
| --- | --- | --- |
| 0 | `src/types.ts` | Domain types, config defaults, `SwarmEvent`, `SwarmPluginApi`, `SwarmCaller`, `SwarmDomainError`, `WatchdogEpochView`, `emitBoardPosted`, `getOwn`/`hasOwn`, `formatSwarmTime`, `assertActiveWorkerCaller`, `canAccessChannel` |
| 1 | `src/mentions.ts` | Alias/channel validation, `stripBoardCode`, `isSwarmDonePost`, `extractMentionTokens`, `resolveMentions`, `groupMembers`, `expandWorkerSlices`, `resolveTargetAliases`, `findReservationConflict` |
| 1 | `src/plan.ts` | `parsePlanContent`, `loadPlan`, and `manageSwarmPlan` (moved home from `board.ts`) |
| 2 | `src/store.ts` | `SwarmStore`: atomic `swarm.json`/`plan.json`, streaming cold `board.jsonl` load (`FileHandle.read` 64 KiB `0x0a` byte scan + `O(1)` in-place `appendFile('\n')` / `truncate` EOF repair), bounded in-memory `boardTail` (`MAX_CACHED_BOARD_ENTRIES = 512`) + early-stopping async `forEachBoardEntry` cold streaming (`forEachEntryAfter`, `readEntriesAfter`, `readLatestEntries`, `readEntriesBySeqs`), `O(1)` `currentWatchdogEpoch()` (`headSeq`, in-memory `stateVersion`, `lastDoneSeq`, `lastRealPost`, `stallsAfterLastReal`, `lastPostByAuthor`), `withStateLock`/`withLock`, and `advanceReadCursors` |
| 3 | `src/channels.ts` | `activeTopicChannels`, `resolveAddChannels`, `manageSwarmChannel` |
| 3 | `src/roster.ts` | `SwarmRoster`: sole owner of `reservations`, `acceptedWorkerConcreteNames`, `addWorkers`, `killWorkers`, worker tool acceptance tracking, and partial-success unexpected error logging |
| 3 | `src/board.ts` | Unified `publishBoardEntry` (post-append emit + doorbell guarantee), `postSwarmMessage`, synchronous `O(1)` `commitWatchdogStallAlert`, `deliverDoorbells`, and `readSwarmBoard` |
| 3 | `src/watchdog.ts` | `StallWatchdog` (5-step flow: `O(1)` pre-check -> `listCoreMembers()` -> single streaming `evaluateStallCandidate` pass -> refresh `listCoreMembers()` outside `withLock` -> synchronous `O(1)` `headSeq` + `stateVersion` commit) and `evaluateStallCandidate` |
| 4 | `src/coordinator.ts` | `TeamSwarm` facade owning `store`, `roster`, `watchdog`, the four Core plugin hook handlers, and read-only status / Markdown table projections (folded back from `status.ts`) |
| 4 | `src/mcp.ts` | `buildSwarmMcpServer` (`McpToolResult` with `value:`), complete nested property descriptions, strict runtime validation, `SwarmDomainError`-aware execution |
| 4 | `src/index.ts` | Plugin factory, config validation, event bus (`emit` + `deepFreeze`), Dispatcher/Team hook wiring |

Deletes `src/kill.ts`, `SwarmBoardContext`, and `SwarmLifecycleContext`.

### 4.2 Verified Defect Fixes

1. **`advanceReadCursors` wedge fix (`store.ts`)**: Treats `observedSeqs.has(entry.seq) || entry.from === caller.alias || entry.kind === 'stall'` as contiguous advancement while still stopping on any unobserved real peer post. Streams via `forEachEntryAfter(minOpenCursor)` in `O(1)` memory so lagging cursors behind the 512-entry tail never skip evicted unread gaps or materialize unbounded arrays.
2. **Prototype-key safety (`types.ts` & all lookups)**: Replaces every unguarded plain-object lookup into `state.members`, `state.channels`, `readSeq`, and `coordinatorReadSeq` with `getOwn`/`hasOwn` (`Object.hasOwn`), eliminating `@constructor`/`#constructor` crashes and watchdog DoS.
3. **Zero Core `AdmissionLedger` pollution (`board.ts`)**: Removes unused doorbell `sourceId` and the dead `res.status !== 'duplicate'` branch so Swarm wakeups do not evict Feishu/cron dedupe keys from Core's global 1,024-entry ring.
4. **Unified durable post commit & publish (`types.ts`, `board.ts`, `roster.ts`)**: Unifies `publishBoardEntry` across `postSwarmMessage` and `commitWatchdogStallAlert` (with leaf `emitBoardPosted` reused by `roster.ts`). When `advanceReadCursors`/`saveState` fails after `appendBoard` commits `seq`, `postSwarmMessage` still emits `board.posted` once and runs `deliverDoorbells` once (logging any secondary failure via `logger.warn`) before rethrowing the original storage error.
5. **`addWorkers` consistency (`roster.ts`, `mentions.ts`)**:
   - Moves `rollbackPendingMember` out of `finally` so `state.members[alias]` is deleted only after `members.close()` succeeds (and in `spawn`'s `.catch()`, only when Core `members.list()` confirms no non-closed member remains, fail-closed if `list()` throws).
   - Defers assignment `appendBoard` into the first shard's `onCreated(concreteName)` callback and tracks `announcementEmitted` in a `finally` block right after `withLock`, guaranteeing zero phantom board posts when all shards fail pre-creation and exactly-once `board.posted` emission even if `advanceReadCursors` or `saveState()` throws.
   - Re-validates `assertActiveWorkerCaller` and `resolveAddChannels` against live `state.channels` inside `onCreated`'s lock so a concurrent `channel archive` during async `spawn` fails cleanly for explicit channels and re-derives live unarchived channels for default/inherited spawns.
   - Preserves unexpected non-`SwarmDomainError` shard failures: all-fail `addWorkers` throws `Error(..., { cause })` / `AggregateError` (propagating out of `mcp.ts` into Core's `McpLeaseRegistry.invoke` error log) while domain-only refusals still throw `SwarmDomainError`; mixed partial-success (`added.length > 0`) logs each unexpected error via `logger.error` while keeping `{ added, board_seq, failed }` unchanged.
   - Reports `ambiguous` retained shards explicitly (`retained: true, concrete_name`) with actionable guidance instead of masking them as rolled-back failures.
   - Blocks concurrent prefix/shard reservation races (`worker` vs `worker-N`) while preserving sequential derived-group creation (`report-1`, `report-2` killed via `report`).
6. **Streaming cold load, bounded cold reads & bounded 5-step Watchdog (`store.ts`, `board.ts`, `watchdog.ts`, `coordinator.ts`)**:
   - Cold `board.jsonl` load streams fixed 64 KiB `Buffer` chunks via `FileHandle.read` scanning raw `0x0a` bytes for exact multi-byte UTF-8 offsets, retaining only the 512-entry `boardTail` plus `O(1)` indexes and repairing unterminated EOF lines in place (`appendFile('\n')` or `truncate(filePath, validByteOffset)`).
   - Cold reads use early-stopping `forEachBoardEntry` (`readEntriesAfter` stops at `limit`/`maxSeq`, `readLatestEntries` keeps an `O(limit)` rolling ring buffer for quiet-channel `read_board`, `readEntriesBySeqs` stops at `wanted.size`/`maxWanted`, `deliverDoorbells` stops once past the 4,000-char cap).
   - `WatchdogEpochView` (`store.currentWatchdogEpoch()`, exposing `headSeq` and in-memory monotonic `stateVersion` incremented on `ensureStateLoaded()` and `saveState()`, with zero new persisted `v1` fields) runs a 5-step stall check: (1) `O(1)` zero-disk pre-check short-circuiting quiet, dormant, cooldown, and exhausted rounds without calling `listCoreMembers()`; (2) `listCoreMembers()` outside `store.withLock`; (3) single streaming `evaluateStallCandidate` pass returning `{ headSeq, stateVersion, alert }` (using `lastPostByAuthor`, early-stopping on the first Priority-1 unanswered `@mention` while retaining at most one Priority-2 fallback, and `O(1)` zero-disk on escalation); (4) refresh `listCoreMembers()` outside `store.withLock`; (5) synchronous `O(1)` `commitWatchdogStallAlert` inside `withLock` verifying `!stopped && !isLeaderBusy() && epoch.state.active && epoch.headSeq === planned.headSeq && epoch.stateVersion === planned.stateVersion && !hasBusyActiveMember(...)` plus target liveness before appending (deleting the redundant channel-archive fallback because unchanged `stateVersion` guarantees identical `state.channels` and `state.members`).
7. **Shadow-state drift, helper prompt, and MCP errors (`roster.ts`, `coordinator.ts`, `mcp.ts`)**:
   - Maps `m.killed || core === undefined || core.status === 'closed'` to `'killed'`, `core.busy` to `'working'`, and `core.status === 'stopped' || core.runtimeStatus === null` to `'stopped'`, fixing post-crash `'waiting'` drift and externally Core-closed members.
   - Filters `assertNoLiveBorrowers` against `coreOther !== undefined && coreOther.status !== 'closed'` so externally closed `inherit` borrowers cannot deadlock `share` owner `kill`.
   - Routes recursive helper launch prompt `[done]` guidance to `@${member.addedBy}`.
   - Converts only `SwarmDomainError` to `{ ok: false, message }` in `mcp.ts`, letting unexpected FS/corruption/Core errors propagate to Core's `McpLeaseRegistry.invoke` error logger; validates `workspace` at runtime and documents `goal.*` and `threads.items.*` schema properties.

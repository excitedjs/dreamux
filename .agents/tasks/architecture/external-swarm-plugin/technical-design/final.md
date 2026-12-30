# Final Technical Design: Plugin Platform Extensions & External Swarm Plugin

Reconciled after independent architecture review (`tm-arch-swarm-nae0`, `gpt-astra`): all five Blocking findings (B1–B5) and all Important/Simplification refinements are incorporated below.

## 1. Core Plugin Platform Extensions (`@excitedjs/dreamux-types` & `@excitedjs/dreamux`)

Zero Swarm-specific nouns, paths, or special cases enter Core or `@excitedjs/dreamux-types`.

### 1.1 Public Contract (`packages/dreamux-types/src/`)

- **Neutral MCP descriptor (`channel.ts` / `plugin.ts`)**:
  - Define `McpToolAnnotations`, `McpToolIcon`, and `McpToolDescriptor` once; keep `ChannelMcpToolAnnotations`, `ChannelMcpToolIcon`, and `ChannelMcpToolDescriptor` as backwards-compatible type aliases.
  - Add `PluginMcpToolResult`, `PluginMcpTool`, and `PluginMcpServer` (`name`, `tools[]`) to `plugin.ts`.
- **Launch drafts & contexts (`plugin.ts`)**:
  - `LaunchDraft`: `{ readonly instructions: string[]; readonly skillSources: AgentRuntimeSkillSource[]; readonly mcpServers: PluginMcpServer[]; onAccepted?: () => void; }` (`onAccepted` fires only after Core validates and atomically merges the tap's sub-draft).
  - `TeamLeaderLaunchDraft extends LaunchDraft`: `{ readonly leaderName: string; }` — keeps `team.hooks.leaderLaunch` arity strictly 1 (`AsyncSeriesHook<[TeamLeaderLaunchDraft]>`) so existing 2-arg `tapAsync(draft, done)` taps never break.
  - `TeammateLaunchDraft extends LaunchDraft`: `{ suppressDefaultMemberChannel: boolean; }` — when set to `true` by a `teammateLaunch` tap, Core omits built-in `member-mcp` (`teammate.send`/`list`), omits the default owner-messaging prompt sentence, and omits both native and requested completion pushback to the owner across initial spawn AND post-restart reopen (zero `identity.json` schema changes!).
  - `dispatcher.hooks.teammateLaunch`: `AsyncSeriesHook<[TeammateLaunchDraft, Readonly<{ teamId: string | null; name: string }>]>`.
- **Inbound TeamLeader hook (`plugin.ts`)**:
  - `TeamLeaderInputContext` exposes `origin: TeamLeaderInputOrigin` alongside `source`, `text`, `appendInstructions`, and `refreshLaunch`. Core assigns `'channel' | 'dispatcher' | 'member' | 'cron' | 'plugin'` at the actual input path.
  - `Team.hooks`: adds `leaderInput: AsyncSeriesHook<[TeamLeaderInputContext]>`.
- **Controlled `Team` plugin port (`plugin.ts`)**:
  - `Team` exposes (implemented directly by `TeamService` to preserve existing instance-identity contracts):
    - `readonly id: string; readonly name: string; readonly workspace: string;`
    - `readonly closed: Promise<unknown>;` (resolves once dissolve/abandonment child teardown completes, preserving `TeamService.closed: Promise<TeamClosedFact>` without wrapping `TeamService`)
    - `readonly members: TeamPluginMembersPort`:
      - `list(): Promise<readonly TeamPluginMemberSummary[]>` (includes authoritative Core activity `busy: boolean` derived from active admitted turns / starting runtime, plus `status`, `runtimeStatus`, `agentRuntime`, `intent`, `workspacePath`, `branch`)
      - `runtimes(): Promise<readonly TeamPluginRuntimeInfo[]>` (async, fenced via `TeammateCollection.getCapabilities()`)
      - `spawn(input: TeamPluginMemberSpawnInput): Promise<TeamPluginMemberSpawnResult>` (reuses `TeammateCollection.spawn` + PR #524 `repo`; supports `onCreated?: (name: string) => void | Promise<void>` invoked AFTER concrete name allocation & identity creation and BEFORE `teammateLaunch` runs so the plugin persists alias mappings before the first launch!)
      - `send(name: string, input: TeamPluginMemberMessageInput): Promise<TeamPluginSubmissionResult>` (non-interrupting `AGENT_TASK_SOURCE` + `AGENT_PEER_REMINDER` delivery; supports `activeOnly?: boolean` so delayed board doorbells never wake a closed/killed record)
      - `close(name: string, note: string): Promise<TeamPluginMemberCloseResult>` (returns authoritative `{ worktree: { path, branch, cleanupState } }`)
    - `TeamPluginMessageInput` carries `text`, optional `attrs`, and optional `sourceId`. The member input adds optional `activeOnly`.
    - `leaderBusy(): boolean` (authoritative Core activity fact for the TeamLeader)
    - `submitLeader(input: TeamPluginMessageInput): Promise<TeamPluginSubmissionResult>` (fenced through Dispatcher work fence + Team open check, using `AGENT_TASK_SOURCE` + `AGENT_PEER_REMINDER`)
- **Dispatcher stop hook (`plugin.ts`)**:
  - `Dispatcher.hooks.stop`: `SyncHook<[]>` — fired synchronously once when `DispatcherLifecycle.close()` raises `fence.close()` so plugins stop timers cleanly without hanging shutdown.

### 1.2 Layering & Implementation (`packages/dreamux/src/`)

- **Foundation catalog validation (`src/mcp/catalog.ts`)**:
  - Move pure `validateMcpToolCatalog` (which depends only on `@modelcontextprotocol/server` and `command/errors.ts`, both foundation/earlier) into `src/mcp/catalog.ts` (`foundation` layer in `.dependency-cruiser.cjs`), keeping `service/mcp/catalog.ts` removed/redirected cleanly so `plugin/hooks.ts` validates each tap's `mcpServers` (non-empty name, valid SDK descriptors, no collision with actual built-in server names or prior taps) BEFORE merging ANY of that tap's `instructions`/`skillSources`/`mcpServers`. A bad tap is isolated and logged completely without crashing launch.
- **Service MCP adapter (`src/service/mcp/plugin-delegates.ts`)**:
  - Converts validated `PluginMcpServer[]` into `McpServerDelegate[]`. Each delegate exposes the plugin's tool descriptors, invokes the selected handler directly under the owner's admission guard, and forwards its success or refusal as a Core result.
- **Session-preserving launch refresh (`src/service/agent/turn.ts`, `runtime-generation.ts`, `service.ts`)**:
  - `TurnTracker` tracks in-flight provider admissions and retained turns. Its `waitIdle(signal?)` returns whether the tracker reached idle before the abort signal fired. `AgentService.isBusy()` also includes a runtime start in flight.
  - `AgentService.submitInput` accepts `prepareLaunch?: PrepareLaunchRefresh`, where `PrepareLaunchRefresh` returns `Promise<TeammateLaunchOptions | null>`. The admission ledger projects the input before runtime admission. A failed admission or a thrown refresh error ends that input's projection with the failure.
  - `LaunchRefreshGate` leaves ordinary inputs concurrent while waiting for idle (#63). During the swap it drains pre-submit work and rechecks activity and unsettled turns. It reserves the refreshing input's pre-submit token before releasing the swap so another refresh cannot overtake it. A host stop or entity close aborts the idle wait. A separate interrupt signal cancels queued refresh submissions during idle wait or runtime replacement and settles them as stopped. Accepted launch options are retained when the old runtime retires during a canceled submission.
  - `RuntimeGeneration.recycleForLaunchRefresh(nextOptions)` serializes through the starting slot, retires any live runtime, and installs refreshed launch options while preserving `session_id`. An unproven stop raises `RuntimeTerminationUnproven` and puts the entity into its closing phase.
  - Launch refresh and degraded-runtime recovery both mute the retiring generation's event sink and release its MCP leases before calling runtime `stop()`. The state lease remains writable during stop for terminal status updates. Core revokes it after the stop attempt. The muted sink prevents the old runtime's `turn.ended` from closing the incoming turn's Feishu receipt. Core still projects a failure if the refresh itself fails.
- **Team plugin port & leader input (`src/service/team/plugin-port.ts`, `leader.ts`, `service.ts`)**:
  - New cohesive `service/team/plugin-port.ts` (service tier in `.dependency-cruiser.cjs` and `service/CLAUDE.md`) provides the plugin hook builders (`leaderLaunch`, `leaderInput`), `prepareLeaderInputForPlugins`, and `createTeamPluginMembersPort` / `submitTeamLeaderFromPlugin`, keeping `team/service.ts` directly implementing `Team` and well under 700 lines.
  - `TeamService.submitInput(input, origin)` runs `this.hooks.leaderInput` (via `leaderInputTaps`), merges `appendInstructions` into the turn's reminder, and when `ctx.refreshLaunch` is true passes `prepareLaunch` into `leader.submitInput(effectiveInput, { prepareLaunch })` (which re-checks `isClosing()` / `status === 'closed'` and recomputes `teamLeaderOptions`).
- **TeammateCollection (`src/service/agent/index.ts`, `launch-options.ts`)**:
  - `spawn` supports optional `onCreated?: (name: string) => void | Promise<void>` called immediately after `agentServiceFactory.create(...)` and BEFORE `teammateOptions(...)` (`teammateLaunch`).
  - `buildTeammateServiceOptions` runs `teammateLaunch` with a frozen `{ teamId, name }` context. It wires plugin MCP delegates and honors `draft.suppressDefaultMemberChannel` by omitting built-in member MCP tools, owner-messaging guidance, and `nativeResultRecipient`.
  - `AgentService` captures `nativeResultRecipient` at entity construction and uses it for native reports and the completion recipient on member sends. The field is absent from `TeammateLaunchOptions`, so a launch refresh cannot change it.
  - `DispatcherAgent.build` also merges `pluginMcpDelegates(draft.mcpServers)` into Dispatcher MCP delegates.

## 2. External Swarm Plugin (`packages/plugins/swarm`, `@excitedjs/dreamux-plugin-swarm`)

The published package depends only on `@excitedjs/dreamux-types`. Dreamux uses
it as a development dependency for integration tests. Each Dispatcher gets a
Team hook, a stop hook, and two independent member launch taps for isolation
and tools. The plugin evicts each Team coordinator on Team close and stops
all watchdogs synchronously on Dispatcher stop.

### Activation and tool scope

`handleLeaderInput` accepts the case-insensitive, word-boundary phrase
`swarm it` only for `channel` and `dispatcher` origin. It persists
`active: true` and requests launch refresh when the Coordinator tools
have yet to be accepted. An active Team is eligible to rebuild the Swarm
launch after a Dispatcher restart. The Coordinator MCP tools, skill,
instructions, and watchdog take effect when Core accepts that launch draft.

Workers receive `post_message`, `read_board`, and the worker schema for
`swarm`. The schema offers status, helper add and kill, and channel
list/subscribe/unsubscribe. The Coordinator has title, plan,
channel create/archive, and sharded add. `add` always requires
`agent_runtime`, validated against the Team's configured runtimes before
any board or roster mutation. The operator selected `teammate.get_capabilities`
for Coordinator discovery. The worker launch prompt names its own runtime
ID and tells it to close unneeded helpers before its final `[done]`.
Every worker call is bound to its concrete Core member identity. The
independent isolation tap suppresses the ordinary member messaging tools
and completion pushback even when the worker Swarm MCP tap is rejected.

### Persistence and lifecycle

The plugin owns the files below under `<stateDir>/<dispatcherId>/<teamId>/`.

- `board.jsonl` is the append-only source of sequence, timestamps, author,
  channel, text, and mentions. A load repairs an unterminated trailing
  line and rejects an invalid committed line.
- `swarm.json` contains version, active flag, title, members, channels, and
  per-channel read cursors. A group is derived from numbered aliases with
  the same prefix when there is no standalone alias for that prefix.
  Member metadata requires the explicit runtime ID and fails loudly on
  corrupted or incomplete records (0.x fail-loud policy, no silent migration).
  Member launch isolation reads this file independently.
- `plan.json` contains `{ version: 1, goal, tasks, threads, updatedAt }`.
  `goal` is null or `{ title, line? }`. `tasks` is a name-to-description map.
  Each thread contains `{ id, title, goal?, tasks }`, where its tasks are
  names in the plan. The Coordinator reads with no write fields and replaces
  the whole file when it supplies any write field. Omitted fields use their
  empty defaults. Loading an existing `plan.json` with an invalid or corrupted
  shape fails loudly.

The store serializes file mutations. Core calls and API events stay outside
the store lock. Alias reservations protect concurrent lifecycle operations
and workers borrowing a shared worktree. Each add publishes the assignment
before spawning any shard; the assignment records only the newly spawned shard
aliases as `mentions` and does not send doorbells for `@mentions` cited as
instructions inside the brief (matching AGY). A new worker receives its scoped
brief directly and starts its subscription cursors at the assignment. Failed or
unaccepted launches are closed and rolled back. An ambiguous launch retains its
mapping only if Core accepted the Swarm tools. A partially successful sharded
add reports both successful and failed aliases. Kill skips already-killed
workers and reports the worktree cleanup outcome for each newly closed worker.
Group kill completes all inherit closures before a share owner can delete a
checkout. An owner with borrowers outside the group still rejects the batch.
`channel list` returns all channels with descriptions, archived flags, and
subscribers for both coordinator and workers (matching AGY); channels scope
the default `read_board` view rather than hiding channel metadata.

### Board and watchdog

Board control markers are parsed outside fenced and inline code. Mentions
match at identifier boundaries and can cross channels. `@all` includes
the coordinator and live workers. `@#<topic>` includes the coordinator
and live subscribers. A worker's default board view includes public and
subscribed posts, its own posts, and posts mentioning it across channels.

A wakeup in a tracked channel includes all unread posts through the
trigger if the formatted range fits within 4,000 characters. An
unsubscribed worker receives the triggering post, with older mentions
available through its default board view. The same
contiguous cursor rule applies to a full wakeup, a board read, a post, and
the author's assignment announcement. A wakeup that exceeds the limit
provides a bounded current post with a `since` or `seqs` recovery hint
and leaves the earlier gap. Explicit inspection of other channels does
not add worker cursor keys. Subscribing starts a channel cursor at the
current head. Unsubscribing removes it.

The watchdog polls with an unreffed timer and uses Core's busy and closed
facts. A Coordinator `[done]` at the start of a `#main` post without mentions
ends the current round. In a quiet round the watchdog first checks
unanswered mentions, then unread posts with no explicit recipients, then
asks the coordinator to move the round forward or close it. Each candidate
is re-evaluated when the alert is appended under the store lock. One
persisted worker alert can escalate to the coordinator after cooldown while
the board stays quiet. A coordinator alert ends escalation until another
real post.

`DreamuxPluginApis['swarm']` emits a shared frozen snapshot for
`board.posted`, `member.updated`, and `plan.updated`.

## 3. Linked Checkout Worktree Source

For a managed worktree based on an explicit linked checkout, Core uses the main
repository root for `source_repo`, `.dreamux-worktree.json`, and
`DREAMUX_SOURCE_REPO`. Core resolves `base_ref` in the linked checkout. This
matches the source selection for implicitly borrowed Team workspaces.

A nested managed worktree also uses this persisted repository root to reopen
after the parent linked checkout is removed.

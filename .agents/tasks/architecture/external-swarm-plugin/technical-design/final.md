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
  - `TeamLeaderInputContext`: `{ readonly source: string; readonly text: string; readonly appendInstructions: string[]; refreshLaunch: boolean; }`.
  - `Team.hooks`: adds `leaderInput: AsyncSeriesHook<[TeamLeaderInputContext]>`.
- **Controlled `Team` plugin port (`plugin.ts`)**:
  - `Team` exposes (implemented directly by `TeamService` to preserve existing instance-identity contracts):
    - `readonly id: string; readonly name: string; readonly workspace: string;`
    - `readonly closed: Promise<unknown>;` (resolves once dissolve/abandonment child teardown completes, preserving `TeamService.closed: Promise<TeamClosedFact>` without wrapping `TeamService`)
    - `readonly members: TeamPluginMembersPort`:
      - `list(): Promise<readonly TeamPluginMemberSummary[]>` (includes authoritative Core activity `busy: boolean` derived from active admitted turns / starting runtime, plus `status`, `runtimeStatus`, `agentRuntime`, `intent`, `workspacePath`, `branch`)
      - `runtimes(): Promise<readonly TeamPluginRuntimeInfo[]>` (async, fenced via `TeammateCollection.getCapabilities()`)
      - `spawn(input: TeamPluginMemberSpawnInput): Promise<TeamPluginMemberSpawnResult>` (reuses `TeammateCollection.spawn` + PR #524 `repo`; supports `onCreated?: (name: string) => void | Promise<void>` invoked AFTER concrete name allocation & identity creation and BEFORE `teammateLaunch` runs so the plugin persists alias mappings before the first launch!)
      - `send(name: string, input: TeamPluginMessageInput): Promise<TeamPluginSubmissionResult>` (non-interrupting `AGENT_TASK_SOURCE` + `AGENT_PEER_REMINDER` delivery; supports `activeOnly?: boolean` so delayed board doorbells never wake a closed/killed record)
      - `close(name: string, note: string): Promise<TeamPluginMemberCloseResult>` (returns authoritative `{ worktree: { path, branch, cleanupState } }`)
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
  - `LaunchRefreshGate` leaves ordinary inputs concurrent while waiting for idle (#63). During the swap it drains pre-submit work and rechecks activity and unsettled turns. It reserves the refreshing input's pre-submit token before releasing the swap so another refresh cannot overtake it. A host stop or entity close aborts the idle wait.
  - `RuntimeGeneration.recycleForLaunchRefresh(nextOptions)` serializes through the starting slot, retires any live runtime, and installs refreshed launch options while preserving `session_id`. An unproven stop raises `RuntimeTerminationUnproven` and puts the entity into its closing phase.
  - Launch refresh and degraded-runtime recovery both mute the retiring generation's event sink and release its MCP leases before calling runtime `stop()`. The state lease remains writable during stop for terminal status updates. Core revokes it after the stop attempt. The muted sink prevents the old runtime's `turn.ended` from closing the incoming turn's Feishu receipt. Core still projects a failure if the refresh itself fails.
- **Team plugin port & leader input (`src/service/team/plugin-port.ts`, `leader.ts`, `service.ts`)**:
  - New cohesive `service/team/plugin-port.ts` (service tier in `.dependency-cruiser.cjs` and `service/CLAUDE.md`) provides the plugin hook builders (`leaderLaunch`, `leaderInput`), `prepareLeaderInputForPlugins`, and `createTeamPluginMembersPort` / `submitTeamLeaderFromPlugin`, keeping `team/service.ts` directly implementing `Team` and well under 700 lines.
  - `TeamService.submitInput(input)` runs `this.hooks.leaderInput` (via `leaderInputTaps`), merges `appendInstructions` into the turn's reminder, and when `ctx.refreshLaunch` is true passes `prepareLaunch` into `leader.submitInput(effectiveInput, { prepareLaunch })` (which re-checks `isClosing()` / `status === 'closed'` and recomputes `teamLeaderOptions`).
- **TeammateCollection (`src/service/agent/index.ts`, `launch-options.ts`)**:
  - `spawn` supports optional `onCreated?: (name: string) => void | Promise<void>` called immediately after `agentServiceFactory.create(...)` and BEFORE `teammateOptions(...)` (`teammateLaunch`).
  - `buildTeammateServiceOptions` runs `teammateLaunch` with a frozen `{ teamId, name }` context. It wires plugin MCP delegates and honors `draft.suppressDefaultMemberChannel` by omitting built-in member MCP tools, owner-messaging guidance, and `nativeResultRecipient`.
  - `AgentService` captures `nativeResultRecipient` at entity construction and uses it for native reports and the completion recipient on member sends. The field is absent from `TeammateLaunchOptions`, so a launch refresh cannot change it.
  - `DispatcherAgent.build` also merges `pluginMcpDelegates(draft.mcpServers)` into Dispatcher MCP delegates.

## 2. External Swarm Plugin (`packages/plugins/swarm`, `@excitedjs/dreamux-plugin-swarm`)

- Compiles strictly against `@excitedjs/dreamux-types` only (zero `@excitedjs/dreamux` import).
- Registered in `rush.json` with `shouldPublish: true` (OIDC trusted-publisher bootstrapped on npm); listed ONLY in `packages/dreamux/package.json` `devDependencies` for real end-to-end integration tests (operators install and enable `npm:@excitedjs/dreamux-plugin-swarm` on demand).
- **One tap per Dispatcher** (`dispatcher.hooks.teammateLaunch` split into independent `swarm-isolation` and `swarm-tools` taps, `dispatcher.hooks.team`, `dispatcher.hooks.stop`): per-Team `TeamSwarm` instances live in a `Map<string, TeamSwarm>`, initialized lazily on `swarm it` (and restoring watchdog on Team rebuild inside `handleLeaderLaunch` when `swarm.json` is active), and evicted on `team.closed` / stopped synchronously on `dispatcher.hooks.stop`.
- **Single-source-of-truth storage** under `<stateDir>/<dispatcherId>/<teamId>/`:
  - `board.jsonl`: append-only NDJSON, authoritative source of monotonic `seq` (truncates/repairs only an unterminated trailing EOF line on recovery while failing loudly on corrupted newline-terminated lines; `lastPostSeq`/`lastPostAt`/`[done]`/watchdog dedupe & cooldown derived directly from board entries).
  - `swarm.json`: atomic temp+rename write holding `{ active, title, members, channels, coordinatorReadSeq, retiredConcreteNames }` (default public channel `#main`; `<name>-<k>` groups derived dynamically from `state.members` in insertion order; loaded independently via `withStateLock` so worker isolation never depends on `plan.json` or `board.jsonl`).
  - `plan.json`: atomic temp+rename write holding `{ goal, tasks, threads }`.
- **Lock-free Core calls**: store serialization queue wraps ONLY state/file mutations; all Core calls (`members.spawn`/`send`/`close`, `submitLeader`) and `api` event emissions run OUTSIDE the store queue to guarantee zero self-deadlock. A single unified `reservations: Map<string, string | null>` (`reservedAliasOrGroup -> parentAlias | null`) coordinates concurrent `add` and `kill` operations and protects live `inherit` borrowers against `share` worktree owner closes.
- **Dynamic `swarm it` activation**:
  - Word-boundary case-insensitive regex `/\bswarm\s+it\b/i` on `team.hooks.leaderInput` (persists `active = true` and sets `ctx.refreshLaunch = true` only; `handleLeaderLaunch` + `draft.onAccepted` is the sole owner of coordinator instructions and watchdog startup).
  - Tracks durable `active: true` AND in-memory `leaderInjected` boolean (reset at `handleLeaderLaunch` entry and set only in `draft.onAccepted`) so if a prior `leaderLaunch` tap failed or collided, a subsequent `swarm it` retries `refreshLaunch = true`.
  - Injects `mcpServers: [swarmServer]`, `skillSources: [{ name: 'swarm', path: <abs skills/ dir>, source: 'plugin:swarm' }]` (containing AGY-aligned `swarm/SKILL.md`), and concise Coordinator guidance instructing AGY/other runtimes to use Dreamux's `swarm` MCP server rather than private single-runtime swarm tools.
- **Full Swarm surface (`mcp.ts`, `coordinator.ts`, `board.ts`, `kill.ts`, `mentions.ts`, `watchdog.ts`)**:
  - Tools: `swarm` (`title`, `agent_runtimes`, `status` returning `{ head, title, active, members, channels, plan }` with `coordinator` + worker rows, `add` with `name`/`brief`/`agent_runtime`/`workspace: 'inherit' | 'share'`/`channels`/`n`/`tasks[]`, `kill` single/group, `channel` `create`/`list`/`subscribe`/`unsubscribe`/`archive`, `plan`), `post_message` (`text`, `channel?`, defaulting workers to their first unarchived topic or `main`), `read_board` (`since?`, `limit?`, `seqs?`, `channel?` supporting `'*'` or default caller view, returning `{ messages: [{ seq, agent, channel, text, time, mentions, kind? }], head }`, or `status: true` returning the compact Markdown roster table in `text` alongside `{ head, members }`).
  - Worker-scoped `swarm`: `status`, `agent_runtimes`, `add` (helpers inherit the adder's unarchived channels and worktree and record `added_by`), `kill` (only helpers with `added_by === caller`), `channel` (`list`, `subscribe`/`unsubscribe` for self/own helpers); every worker caller is bound to its live `concreteName` (`isMemberCollaborating`).
  - The [operator decision](../requirement.md#operator-decision-after-the-architecture-audit) removes runtime replacement for existing Swarm workers and Core's idle-only close option. Runtime selection happens on `add`.
  - The add path validates an explicit runtime before creation, reserves aliases, and appends a public assignment before launching any shard. Each shard starts with the scoped brief and read cursors at the assignment sequence. It produces no additional doorbell for that assignment. A partial start returns successful `added` entries and `failed` aliases with errors, preserving started workers.
  - The close path protects owners with live worktree borrowers and returns Core's worktree outcomes in `worktrees`, including the path and cleanup state of retained checkouts. The `swarm` tool is marked destructive. Reading messages advances durable cursors, so `read_board` is not marked read-only.
  - Worker launch instructions, default posts, and helper channel inheritance share unarchived topic selection. Subscribing resets the per-channel cursor to board head. Archived history remains readable.
  - Both roster status displays use one authenticated snapshot, and the MCP action catalog owns access to plan management.
  - Launch handling: `ambiguous` retains mapping (avoiding duplicate spawns); definitive failure or unaccepted Swarm MCP tools closes once (propagating close failure with mapping intact for retry, rolling back mapping only after confirmed close).
  - Mention router (AGY cross-channel semantics): `@<alias>`, `@<group>`, `@all` cross channels to reach live targets whatever channel the post is in; `@#<channel>` wakes live subscribed members plus `@coordinator`; `@#main` is refused verbatim (`'@#main' is not supported; use '@all' to address everyone`); deduplicated by concrete member; excludes self, `killed`, and retired members; emits explicit warnings for unknown/killed/retired/archived/placeholder mentions. Wakeup delivery sends `[swarm] #seq (#channel) @from (<YYYY-MM-DD HH:MM:SS>)\n<full text>` (up to 4,000 chars, advancing `readSeq` on full regular delivery and appending `Call read_board(seqs=[seq]) for full text.` only when truncated).
  - Zero-token `StallWatchdog`: unreffed timer checking all-idle (`!team.leaderBusy()` && every collaborating non-closed member `!busy`), skipping workers that are missing from the Core roster or Core-`closed`, archived channels, and entries at/before the latest coordinator `[done]` (no `@`) post, resolving replies by latest author post across channels while keeping read cursors per channel, and combining final evaluation + `appendBoard` inside a single store lock (`commitWatchdogStallAlert`) while keeping Core queries, event emit, and doorbells outside the lock.
  - Published `DreamuxPluginApis['swarm']`: `subscribe(listener)` broadcasting one shared deeply frozen read-only snapshot per `board.posted`, `member.updated`, and `plan.updated` event.

## 3. Linked Checkout Worktree Source

For a managed worktree based on an explicit linked checkout, Core uses the main
repository root for `source_repo`, `.dreamux-worktree.json`, and
`DREAMUX_SOURCE_REPO`. Core resolves `base_ref` in the linked checkout. This
matches the source selection for implicitly borrowed Team workspaces.

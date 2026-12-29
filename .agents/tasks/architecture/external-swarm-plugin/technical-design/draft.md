# Draft Technical Design: Plugin Platform Extensions & External Swarm Plugin

The [final design](final.md) and [operator decision](../requirement.md#operator-decision-after-the-architecture-audit) supersede this draft.

## 1. Guiding Principles (Entropy & Boundaries)

- **Core knows zero Swarm concepts.** Every change in `@excitedjs/dreamux-types` and `@excitedjs/dreamux` is a general-purpose plugin platform capability usable by any external plugin (Swarm, memory, issue trackers, review boards).
- **Reuse existing Core mechanisms, never duplicate them.**
  - Plugin MCP servers compile straight into Core's existing `McpServerDelegate` + `McpLeaseRegistry` + stdio shim.
  - Swarm workers are ordinary `TeammateCollection` entities created with PR #524's Record-First `repo` worktrees and governed by standard `team.dissolve` precheck/reclamation.
  - Dynamic activation on `swarm it` reuses every runtime's existing `session_id` resume path (`RuntimeGeneration.stopRuntime()` + options swap + next `ensureStarted()`).
- **Strict package boundary.** `packages/plugins/swarm` depends only on `@excitedjs/dreamux-types` (plus Node built-ins).

## 2. Part A — `@excitedjs/dreamux-types` & Core Changes

### 2.1 Public Plugin Contract (`packages/dreamux-types/src/plugin.ts`)

1. **Plugin MCP server types** (reusing `ChannelMcpToolDescriptor` / `JsonValue` from `channel.ts` & `json.ts` — or exporting a neutral alias `PluginMcpToolDescriptor = ChannelMcpToolDescriptor` so no schema type is duplicated):
   - `PluginMcpToolResult`: `{ readonly structured: Record<string, unknown>; readonly text?: string }`
   - `PluginMcpTool`: `{ readonly descriptor: ChannelMcpToolDescriptor; execute(args: Readonly<Record<string, JsonValue>>): Promise<PluginMcpToolResult> }`
   - `PluginMcpServer`: `{ readonly name: string; readonly tools: readonly PluginMcpTool[] }`
   - Extend `LaunchDraft`: add `readonly mcpServers: PluginMcpServer[];`
2. **Launch contexts**:
   - `team.hooks.leaderLaunch`: `AsyncSeriesHook<[LaunchDraft, Readonly<{ leaderName: string }>]>` (existing 1-arg taps remain source-compatible in TS/JS!).
   - `dispatcher.hooks.teammateLaunch`: `AsyncSeriesHook<[LaunchDraft, Readonly<{ teamId: string | null; name: string }>]>` (additive property `name`, 100% backwards-compatible).
3. **Inbound TeamLeader hook & launch refresh (`Team.hooks.leaderInput`)**:
   - `TeamLeaderInputContext`:
     ```ts
     export interface TeamLeaderInputContext {
       readonly source: string;
       readonly text: string;
       readonly appendInstructions: string[];
       refreshLaunch: boolean;
     }
     ```
   - `Team.hooks`: add `leaderInput: AsyncSeriesHook<[TeamLeaderInputContext]>`.
4. **Narrow `Team` plugin orchestration port** (on `Team` interface):
   - `readonly closed: Promise<void>` (already on `TeamService`, narrowed to `Promise<void>` on the public interface).
   - `readonly members: TeamPluginMembersPort`:
     - `list(): Promise<readonly TeamPluginMemberSummary[]>`
     - `runtimes(): readonly TeamPluginRuntimeInfo[]`
     - `spawn(input: TeamPluginMemberSpawnInput): Promise<TeamPluginMemberSpawnResult>` (supports `namePrefix`, `prompt`, `intent`, `identity?`, `agentRuntime?`, `repo?`, `memberChannel?: 'default' | 'plugin-only'`)
     - `send(name: string, input: TeamPluginMessageInput): Promise<{ status: string; error?: string }>`
     - `close(name: string, note: string): Promise<void>`
   - `submitLeader(input: TeamPluginMessageInput): Promise<{ status: string; error?: string }>`
5. **Dispatcher shutdown hook**:
   - `Dispatcher.hooks.stop`: `SyncHook<[]>` — fired inside `DispatcherLifecycle.close()` so plugins stop timers cleanly.

### 2.2 Core Wiring (`packages/dreamux/src/`)

1. **`plugin/hooks.ts`**:
   - Update `LaunchComposition` and `launchDraftTaps` to carry `mcpServers: PluginMcpServer[]`, validating non-empty server names and rejecting duplicates within/across taps (logging and dropping the offending tap without breaking launch).
   - Add `pluginMcpDelegates(servers: readonly PluginMcpServer[], reservedNames: ReadonlySet<string>, log: DreamuxLogger): McpServerDelegate[]` converting validated `PluginMcpServer`s to `McpServerDelegate`s (rejecting reserved Core names `teammate`, `team`, `cron`, `channel-*` and using `runDelegateTool`).
   - Guard `leaderInput` with a new thin `isolatedAsyncTaps` (or reuse `launchDraftTaps`-style per-tap isolation where each tap's exception is logged and skipped while valid `appendInstructions` / `refreshLaunch = true` from healthy taps survive!).
2. **`service/agent/runtime-generation.ts` & `service/agent/service.ts`**:
   - `RuntimeGeneration`: change `private options: TeammateServiceOptions` (mutable only via `replaceOptions(next)`), and add `hasLiveRuntime(): boolean`.
   - `AgentService.refreshLaunch(nextOptions: Omit<TeammateServiceOptions, 'role'>)`:
     - Runs under `enterOrdinaryMutation('launch refresh')`.
     - If `this.turns.hasUnsettled()`, awaits active turn settlement (`await this.turns.drain()`) before stopping so an in-flight turn is never abruptly killed.
     - Calls `await this.runtimeGeneration.stopRuntime()` (no-op if not started; if started, stops child, releases old MCP leases, preserves `identity.session_id` on disk).
     - Calls `this.runtimeGeneration.replaceOptions({ ...nextOptions, role: this.role })`.
     - If `this.phase !== 'active'` after awaiting, returns safely without starting anything.
3. **`service/team/leader.ts` & `service/team/service.ts`**:
   - `teamLeaderOptions` passes `{ leaderName }` to `composeLaunchDraft(team.hooks.leaderLaunch, baseSkills, { leaderName })`, appends `pluginMcpDelegates(draft.mcpServers, ...)` to `delegates`.
   - `TeamService.submitInput(input)`:
     - Runs `this.hooks.leaderInput` with `{ source: input.source, text: input.text, appendInstructions: [], refreshLaunch: false }`.
     - If `ctx.refreshLaunch`: calls `await this.refreshLeaderLaunch()` (serialized via a single nullable promise or `enterOrdinaryMutation` on the leader) which recomputes `teamLeaderOptions` and calls `await leader.refreshLaunch(nextOptions)`.
     - If `ctx.appendInstructions.length > 0`: merges them cleanly into the submitted `reminder` (or appended text block) for that turn without mutating `input`.
     - Proceeds with normal `leader.submitInput(effectiveInput)` — which starts/resumes the leader with the exact `session_id` and updated MCP servers/skills/systemPrompt.
   - `TeamService` implements `Team.members` and `Team.submitLeader` by delegating straight to its own `teammateCollection`, `config`, `agentRuntimeProviders`, and `submitInput` (all fenced by `admitTeam`!).
4. **`service/agent/index.ts`**:
   - `teammateOptions` passes `{ teamId: this.teamScope, name: identity.name }` to `teammateLaunch`, and wires `pluginDelegates` from `draft.mcpServers` into `mcp.delegates` for BOTH ordinary members (`[memberMcp, ...pluginDelegates]`) AND `memberChannel: 'plugin-only'` members (`[...pluginDelegates]`, omitting `memberMcp` and `nativeResultRecipient`!).
   - `TeammateCollection.spawn` accepts optional `memberChannel?: 'default' | 'plugin-only'` (default `'default'`, untouched for all existing callers).
5. **`service/dispatcher-service/index.ts` & `lifecycle.ts`**:
   - `DispatcherAgent.build` also merges `pluginMcpDelegates(draft.mcpServers)` into Dispatcher's MCP delegates for consistency across all three launch hooks (`launch`, `leaderLaunch`, `teammateLaunch`).
   - `DispatcherLifecycle.close()` fires `hooks.stop.call()` during teardown.

## 3. Part B — External Swarm Plugin (`packages/plugins/swarm`)

Package: `@excitedjs/dreamux-plugin-swarm` (`packages/plugins/swarm/`, `shouldPublish: false` in `rush.json`, zero dependency on `@excitedjs/dreamux`).

### 3.1 Files (all <= 700 lines, async IO only)

- `src/types.ts`: Board entry, member record (alias ↔ concrete Dreamux member name, `added_by`, `channels`, `group`, `readSeq`, `lastPostSeq`, `lastPostAt`, `killed`), channel record, `plan.json` schema, plugin config (`triggerKeyword`, `stallCheckIntervalMs`, `stallThresholdMs`), and `DreamuxPluginApis` augmentation (`SwarmPluginApi` with `subscribe`).
- `src/store.ts`: Per-Team serialized async file store under `<stateDir>/<dispatcherId>/<teamId>/`:
  - `board.jsonl` (append-only NDJSON, monotonic `seq` starting at 1)
  - `swarm.json` (atomic temp+rename write: `active`, `title`, `members`, `channels`, `groups`, `lastSeq`)
  - `plan.json` (atomic temp+rename write: `{ goal, tasks, threads }`)
- `src/mentions.ts`: Deterministic mention parser supporting `@<alias>`, `@<group>`, `@all`, `@#<channel>`, `@coordinator`, plus placeholder/unknown/killed/archived diagnostics (explicit warnings, never silent drops).
- `src/coordinator.ts`: Per-Team `TeamSwarm` runtime orchestrator:
  - Handles `activateOnInbound(text)` (word-boundary case-insensitive `swarm it` match -> persists `active = true`, triggers `refreshLaunch = true`).
  - Executes `post_message`, `read_board`, `swarm` (`title`, `models`, `status`, `add` including `n`/`tasks` pools + `workspace: 'inherit' | 'share'` + `channels`, `kill` single/group, `channel` ops, `plan` update).
  - Routes doorbell wakeups through `team.members.send` / `team.submitLeader`, excluding self, honoring channel subscriptions & cross-channel `@mention` / `@#channel`.
  - Runs zero-token `StallWatchdog` (unreffed timer, stopped on `team.closed` & `dispatcher.hooks.stop`; auto-dormant after `[done]`; detects all-idle + unread posts or unanswered `@mention` and posts at most one `[stall]` alert with cooldown).
- `src/mcp.ts`: Builds `PluginMcpServer` (`name: 'swarm'`) for Coordinator (full actions) and for Workers (restricted `post_message`, `read_board`, `swarm` with `status`/`models`/`add` helper/`kill` own helpers/`channel` self+helpers).
- `src/index.ts`: Default export `createSwarmPlugin(): DreamuxPlugin` wiring `host.hooks.dispatcher` -> `dispatcher.hooks.team` -> `leaderInput`, `leaderLaunch`, `teammateLaunch`, `stop`, and publishing `api: SwarmPluginApi`.
- `skills/swarm/SKILL.md`: Concise Coordinator & Worker playbook injected via `LaunchDraft.skillSources` ONLY when `active === true`.

## 4. Open Questions for Independent Architect Review (`gpt-astra`)

1. Is `Team.hooks.leaderInput` + `AgentService.refreshLaunch()` the lowest-entropy way to do dynamic `swarm it` injection, or is there a cleaner seam (e.g. concurrency with concurrent `submitInput` calls or mid-turn `swarm it`)?
2. Should `PluginMcpTool` / `PluginMcpServer` share `ChannelMcpToolDescriptor` or introduce a neutral `McpToolDescriptor` in `@excitedjs/dreamux-types`?
3. Are there any subtle failure modes when `swarm` spawns a worker with `memberChannel: 'plugin-only'` (e.g., if the Team restarts, how does `TeammateCollection` know on reopen that this member was `plugin-only` without polluting `identity.json` — OR should `teammateLaunch` itself allow the plugin to suppress `member-mcp` / `nativeResultRecipient`?) — **CHECK THIS CAREFULLY!**
4. Any `.dependency-cruiser.cjs`, `knip`, or `TeamService` 700-line cap hazards?

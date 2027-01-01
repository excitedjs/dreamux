# Plugins

What: the plugin mechanism. A plugin is a package whose zero-argument factory
returns a `DreamuxPlugin`; it can register providers, tap lifecycle hooks, and
publish an api to other plugins. Core flow stays hard-coded: objects fire hooks
when they are constructed and hand themselves to the taps, typed as a narrow
public interface.

## Ownership

| Concern                                                                                                                     | Owner                                          |
| --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Plugin contract (`DreamuxPlugin`, `ContributeHost`, `ServerHost`, `Dispatcher`, `Team`, `LaunchDraft`, `DreamuxPluginApis`) | `/packages/dreamux-types/src/plugin.ts`        |
| Neutral MCP tool descriptor and result types (`McpToolDescriptor`, `McpToolResult`)                                         | `/packages/dreamux-types/src/mcp.ts`           |
| `plugins[]` parsing, import, factory, same-name checks, `contribute`, `config.read`                                         | `/packages/dreamux/src/plugin/loader.ts`       |
| Top-level hooks, `server`, api publication                                                                                  | `/packages/dreamux/src/plugin/host.ts`         |
| Tap isolation, owner attribution, and `leaderInputTaps`                                                                     | `/packages/dreamux/src/plugin/hooks.ts`        |
| Launch draft composition, MCP validation, and deferred `commitAccepted()`                                                   | `/packages/dreamux/src/plugin/launch-draft.ts` |
| Built-in plugin ids and the always-loaded list                                                                              | `/packages/dreamux/src/registry/builtins.ts`   |
| Per-plugin state directory path (`pluginStateDir`)                                                                          | `/packages/dreamux/src/platform/paths.ts`      |
| Doctor rows                                                                                                                 | `/packages/dreamux/src/cli/doctor-plugins.ts`  |
| Built-in bootstrap plugin                                                                                                   | `/packages/plugins/bootstrap/src/index.ts`     |
| External Swarm plugin                                                                                                       | `/packages/plugins/swarm/src/index.ts`         |

A plugin compiles against `@excitedjs/dreamux-types` only and never imports
`@excitedjs/dreamux` (the provider import boundary applies to plugin packages
too, and `packages/eslint-config` bans `@excitedjs/dreamux-plugin-swarm` from
Core source). The contract names tapable's `SyncHook`, `AsyncSeriesHook` and
`TypedHookMap` directly, so `@excitedjs/dreamux-types` carries `tapable` as its
one dependency, used by type only; a second Dreamux-authored definition of the
same hook classes would be a copy that can drift. `TypedHookMap` exists only in
tapable 2.3's declarations, so the `~2.3.3` range is a floor.

## Hook Tree

```text
host.hooks.dispatcher            after a DispatcherService is constructed
└─ dispatcher.hooks
   ├─ launch                     each Dispatcher Agent construction
   ├─ teammateLaunch             each ordinary TeamMate's Agent construction
   ├─ createTeam                 each non-replay `team.create` request, before the Team is built
   ├─ team                       after a Team's record is committed (create) or state recovered (rebuild)
   │  └─ team.hooks
   │     ├─ leaderLaunch         each TeamLeader Agent construction (and session-preserving refresh)
   │     └─ leaderInput          each admitted TeamLeader input submission (`refreshLaunch`)
   └─ stop                       synchronously once when DispatcherLifecycle.close() closes admission
host.hooks.plugin.for(name)      once, with plugin <name>'s api, at the end of loading
```

| Hook                              | Fires in                                                                                                                                                                  | Fires                                                                                                                                                                                                                                                                                        | Does not fire                                                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `host.hooks.dispatcher`           | `Dispatchers.get` (`/packages/dreamux/src/service/dispatchers/index.ts`), after the service is cached                                                                     | once per Dispatcher object, including a disabled Dispatcher a Command materializes                                                                                                                                                                                                           | again for the cached object                                                                                                           |
| `dispatcher.hooks.launch`         | `DispatcherAgent.build()` (`/packages/dreamux/src/service/dispatcher-service/agent.ts`)                                                                                   | each Dispatcher input-source start                                                                                                                                                                                                                                                           | a runtime process restart inside the same Agent                                                                                       |
| `dispatcher.hooks.teammateLaunch` | `TeammateCollection.teammateOptions` (`/packages/dreamux/src/service/agent/index.ts`, via `/packages/dreamux/src/service/agent/launch-options.ts`)                        | each construction of any TeamMate's Agent — Dispatcher-spawned, a Team member, or a Workflow agent (`createLocked`); `context` carries `{ teamId, name }` (`teamId` is `null` for a dispatcher-owned one), `TeammateLaunchDraft` supports `suppressDefaultMemberChannel`, and plugin `mcpServers` remain allowed alongside `instructions` and `skillSources` | the Dispatcher's own Agent or a Team's leader (see `launch` / `leaderLaunch`); a runtime process restart inside the same AgentService |
| `dispatcher.hooks.createTeam`     | `TeamCollection.createFromRequest` (`/packages/dreamux/src/service/team/index.ts`)                                                                                        | once per `team.create` request that is not a replay of an already-accepted one, after the replay check and before the Team's repo/skill-source translation and construction; an `AsyncSeriesWaterfallHook`, so each tap returns the value the next tap (and finally the translation) sees    | `rebuild`; a replayed `request_id` (decided against `payloadHash` alone, before this hook runs)                                       |
| `dispatcher.hooks.team`           | `TeamService` `createNew` and `rebuild` (`/packages/dreamux/src/service/team/service.ts`), by calling the actual `dispatcherHooks.team` object                                                 | create (after `record.create` commits and before leader creation) and rebuild (after roster seeding, leader identity open, and `workflowService.recover()` succeed); `ctx.origin` says which                                                                                                | discarded name-taken create candidates, pre-record failures, rebuild recovery failures, or replayed `request_id`                      |
| `dispatcher.hooks.stop`           | `DispatcherLifecycle.close()` (`/packages/dreamux/src/service/dispatcher-service/lifecycle.ts`), synchronously right when the work fence closes                           | once per Dispatcher shutdown so plugins can stop timers and background tasks without blocking teardown                                                                                                                                                                                       | more than once per Dispatcher                                                                                                         |
| `team.hooks.leaderLaunch`         | `teamLeaderOptions`, reached through `TeamService.buildLeader` and session-preserving refresh (`/packages/dreamux/src/service/team/leader.ts`)                            | `TeamService.createNew`, `.rebuild`, and when `leaderInput` sets `refreshLaunch = true` (directly stopping and recycling the live runtime while preserving `session_id`); draft is `TeamLeaderLaunchDraft` carrying `leaderName`                                                               | a degraded runtime restart inside the same AgentService; creation-failure cleanup                                                     |
| `team.hooks.leaderInput`          | `TeamService.submitInput` (`/packages/dreamux/src/service/team/service.ts`), invoked inside `AgentService`'s `AdmissionLedger.admit` before display projection             | every non-duplicate admitted TeamLeader input submission on an open Team (rechecking `assertOpen()` both before and after `runLeaderInputHook`); taps receive `{ origin, text, refreshLaunch }` and may set `refreshLaunch = true` to request a session-preserving launch refresh           | non-leader submissions, duplicate `sourceId` deliveries, automatic completion pushbacks, or closing Teams                             |

`dispatcher.hooks.createTeam` hands a tap the caller's own wire-shaped
`TeamCreateParams` (`TeamCreateCommand` without `request_id`, since replay
identity is already decided) and expects the same or a changed value back;
`undefined` means unchanged. A tap that changes `leader.skill_sources` or
`repo` gets exactly the fence and translation an admin-supplied value already
gets — `TeamCollection.createFromRequest` re-validates the hook's own
`leader.skill_sources` structurally (a tap need not even be written in
TypeScript) before running it through the same mandatory-root injection
(`TEAM_LEADER_REQUIRED_SKILL_SOURCES`) and repo→worktree mapping
`commands.ts`/`mcp.ts` used to each do for themselves before calling
`createFromRequest`; both callers now build only the wire-shaped
`TeamCreateCommand` and forward it unchanged.

`dispatcher.hooks.teammateLaunch` is one hook object on the Dispatcher, not one
per Team: a Team-scoped construction reaches it through the same
`AsyncSeriesHook` its `TeamCollectionOptions`/`TeamServiceDeps` forward
unchanged from the Dispatcher, naming its own id as the call's context instead
of holding a separate hook instance. Required skill roots for its fence are
exactly `identity.skill_sources` (whatever the TeamMate's identity already
carries) — an ordinary TeamMate has no bundled skill root the way the
Dispatcher (`dispatcher` + `shared`) and a TeamLeader (`team-leader` + `shared`

- identity roots) do.

Semantics that follow from the sites:

- Launch hooks run at Agent construction (and, for `leaderLaunch`, when a
  `leaderInput` tap sets `refreshLaunch = true` to trigger a session-preserving
  launch refresh inside `AgentService` via `/packages/dreamux/src/service/agent/launch-refresh.ts`
  and `RuntimeGeneration.recycleForLaunchRefresh`), not at degraded runtime
  process restart. Every `LaunchDraft` carries `instructions`, `skillSources`,
  `mcpServers` (`PluginMcpServer[]`, validated atomically per tap in
  `/packages/dreamux/src/plugin/launch-draft.ts` via foundation `mcp/catalog.ts`
  against built-in and earlier plugin server names and wired through
  `/packages/dreamux/src/service/mcp/plugin-delegates.ts` into
  `McpLeaseRegistry`, validating every returned result with
  `assertDelegateResult` inside `McpLeaseRegistry.invoke`), and an optional
  `onAccepted` callback. `onAccepted` is deferred until
  `ComposedLaunchDraft.commitAccepted()` runs after Core commits the
  constructed agent or applied launch refresh (never mid-hook, and never when
  `recycleForLaunchRefresh` aborts or fails; an unreadable Core/identity
  required skill root degrades only `skillSources`, so any accepted tap —
  including a skill-only tap — still invokes `onAccepted`).
- `TeamLeaderInputContext.origin` is assigned by the Core entry point:
  `channel` for Channel Commands, `dispatcher` for Dispatcher MCP and admin
  Commands, `member` for a TeamMate messaging its TeamLeader, `cron` for a
  Team scheduled fire, and `plugin` for `Team.submitLeader`.
  `TeamService.submitInput` checks `assertOpen()` both before and after
  `runLeaderInputHook` so a force dissolve racing an async `leaderInput` tap
  rejects with `TeamClosedError` before display projection or submission.
  A session-preserving refresh directly stops the live runtime via
  `recycleForLaunchRefresh` (settling any active turn as `stopped` while
  preserving `session_id`) while holding `swap` so concurrent completions and
  ordinary inputs join the replacement generation instead of entering the dying
  runtime — while normal active turns with no refresh stay 100% non-blocking
  (#63). Retiring Gen-1 `turn.ended` events carry
  `TeammateActivityEvent.continues = true` whenever `AgentDisplayStream`'s
  `announcedQueuedWork` set has queued follow-up work
  so Channels render failure reasons without closing the open turn surface;
  queued refreshes coalesce via happens-before prepare counters, and Gen-2
  start hands off before releasing `swap` so concurrent member completions
  are not dropped. Interrupting the leader while a refresh submission composes
  launch options or tears down the runtime settles that submission as
  `stopped`: an interrupt during `compose()` aborts cleanly before teardown
  without replacing the runtime or firing `onAccepted` (preserving the live
  runtime's event lease), while if runtime teardown (`recycleForLaunchRefresh`)
  has already begun, its accepted contributions are installed for the next
  runtime start without starting that runtime early.
- `Team` also exposes a controlled plugin orchestration surface: `members`
  (`list` with authoritative Core `busy`, `runtimes`, `spawn` with `onCreated`,
  `send` with `activeOnly`, `close(name, note)`), `leaderBusy()` (including
  worktree materialization and launch refresh), `submitLeader()`, and
  `closed: Promise<unknown>` (which resolves once dissolve/abandonment teardown
  finishes, including post-handoff `rebuild` leader-build failures via
  `retireUnclosed()`).
- `TeamPluginMessageInput` carries `text`, optional `attrs` (keys must match
  `SAFE_TAG_NAME`), and optional `sourceId`. Only `members.send` takes
  `TeamPluginMemberMessageInput`, which adds optional `activeOnly` to keep a
  closed or closing member dormant.
- `dispatcher.hooks.team` fires only after `record.create` commits (in
  `createNew`) or after `seedMembers()`, `openTeamLeader()`, and
  `workflowService.recover()` succeed (in `rebuild`). Discarded name-taken
  create candidates and pre-record/recovery failures never reach plugins, and
  any post-handoff construction failure settles `team.closed`, so per-Team
  plugin state attached in `dispatcher.hooks.team` and cleaned up on
  `team.closed` does not leak.
- During Team creation and rebuild, `TeamService.buildLeader` invokes
  `teamLeaderOptions` in `/packages/dreamux/src/service/team/leader.ts`. On
  rebuild, `openTeamLeader` reads and checks the stored identity first. A
  launch refresh calls the same options builder on the existing leader. If
  creation fails after publication, `abandonCreated` closes any constructed
  children and resolves `team.closed`.
- No Team close hook exists. There is also no post-creation hook (R48 deleted
  `team.hooks.created`, its background scheduling, and the shutdown drain that
  awaited it): a fact after an action is an event, and the event stream is
  where that belongs if a need for it ever appears, not a hook plugins tap.

`Dispatcher.cwd` is a `string`: config parsing requires a non-empty
`dispatchers[].cwd` on every entry, enabled or not, so a disabled Dispatcher a
Command materializes carries one too.

The objects handed to taps are the real `DispatcherService` and `TeamService`;
plugins see only the `Dispatcher` / `Team` interfaces, and no mapping object
sits in between. The hook tables are frozen at construction. The services'
other public members stay public because core callers use them; the interface,
not TS visibility, is what bounds a plugin. That bound is static typing only: a
plugin that casts the object reaches every public member. The plugin contract promises no
compatibility and has no deprecation cycle: when it changes, the built-in
plugins change with it.

## Loading

`plugins[]` is an optional top-level config array; each entry is a ref string
or `{ ref, config }`, with `builtin:<id>` or `npm:<package>[#export]` refs.
`builtin:codex`, `builtin:claude-code`, and `builtin:feishu` are loaded always,
before the listed entries, and are not listed; `builtin:bootstrap` is opt-in,
and an installed build currently fails to load it because its package is not
published (R56).

Builtin composition names each package's plugin factory export. Configured npm
plugins continue to select their default or explicit `#export`. The official
packages' provider defaults and named plugin exports are described by
[provider runtime](provider-runtime.md#ownership); an explicit official plugin
entry is still refused as a duplicate of its always-loaded plugin.

Order, all inside `loadConfig` except the last two steps:

1. Parse `plugins[]` (before any import: a malformed entry has no later
   validation pass that would report it).
2. For the always-loaded refs, then each entry in file order: import the
   package, call the synchronous factory, reject a duplicate plugin name
   ignoring ASCII case and naming both original spellings and
   sources, run `contribute`. A contributed provider is registered as
   `builtin:<name>` through `registerBuiltinProvider`, so config addresses it
   with the same ref grammar; a provider name already taken by another plugin
   fails naming both sources.
3. Load and validate provider refs as before; refs to contributed providers
   resolve from the registry like any built-in. A `builtin:<name>` ref that no
   loaded plugin contributes and Dreamux does not ship fails loading with that
   statement, which is what an operator sees after removing a plugin from
   `plugins[]` while config still addresses its provider.
4. Run each plugin's synchronous `config.read` on its entry's `config`.
   A `config` block
   for a plugin with no `config.read` is ignored: a plugin with no reader has
   nowhere to route the block that would give it effect. An unrecognized key
   on a `plugins[]` entry is ignored, as everywhere else in config.json.
5. `startPlugins` (serve and doctor only): run every `server`.
6. For each plugin with an `api`, call the taps on `hooks.plugin.for(name)`.
   This runs last because tapable hooks do not replay: a plugin loaded later
   must still get to tap an earlier plugin's api. A plugin that is not loaded
   never fires its `for(name)`, so an optional dependency needs no check.

Tap names are free-form. Every hook core creates gets a `register`
interceptor at construction that records the tap's owner: the plugin whose
`server` is running, or the plugin whose wrapped tap is executing. The owner
travels in an `AsyncLocalStorage`, so a tap registered inside another tap,
including after an `await`, gets the right owner. Failure logs, load errors
and doctor rows attribute taps by owner. A tap registered outside any plugin
context (for example from a Feishu extension's event handler) has no owner
and is reported by its tap name.

`contribute` and `server` only register and tap; they do no IO. `dreamux
doctor` runs both while a daemon may be live, and at load time no Dispatcher or
channel exists to own a resource. Resources belong to object lifecycles: a
channel's initialize / start / close, or a hook callback, which may read and
write files.

`ContributeHost.logger` is a stderr logger created inside `loadConfig` (serve's
file logger does not exist yet); `ServerHost.logger` is serve's logger bound
with `plugin: <name>`.

`ServerHost.stateDir` (R50) is the plugin's own durable state directory,
`pluginStateDir(name)` (`state/plugins/<name>/`), handed to every plugin's
`server` call alongside `config` and `logger`. Core neither creates the
directory nor reads inside it — a plugin that needs one creates it lazily on
its own first write, the same way every other Dreamux store does.
`contribute`/`config.read` do not get it: nothing at that phase does IO.

`constructPlugin` (step 2 above) validates the factory-returned `name` against
a safe single-segment pattern (1-64 ASCII letters/digits/dot/underscore/dash,
starting with a letter or digit) and fails loading with `PluginLoadError`
otherwise, so `pluginStateDir` uses it verbatim, with no separate sanitizing
step: `name` becomes the `state/plugins/<name>` segment directly, so an
unvalidated name could let two distinct plugins collide on one directory (a
lossy sanitizer alone maps both `@acme/tool` and `_acme_tool` to
`_acme_tool`) or resolve to `.`/`..` and escape `state/plugins/`.
The duplicate-name comparison also rejects simultaneously loaded ASCII case
aliases such as `Foo` and `foo`, which would share state on a case-insensitive
filesystem. A single mixed-case name keeps its original state path and API key;
no name or existing directory is rewritten.

## Failure Semantics

- Load phase (import, factory, `contribute`, `config.read`, `server`, and the
  `hooks.plugin.for(name)` taps): a throw is a `PluginLoadError` naming the
  plugin and phase. `serve` fails to start. Doctor reports one failed
  `plugin <name>` row in place of the per-plugin rows and continues. The `for(name)` taps are load phase
  because name collisions a published api enforces (for example Feishu
  extension tool names) are raised inside them and must be hard errors.
  Factories and config readers reject thenable results with phase attribution
  and observe their rejected promises before failing loading. A config reader
  never publishes a Promise as the plugin's validated configuration.
- Core runs every hook with tapable's own `hook.call` / `hook.promise`, so
  interceptors plugins add with `hook.intercept` run. Isolation comes from two
  interceptors core installs on a hook before any plugin sees it: a `register`
  interceptor wraps each tap's `fn` as the tap registers, and core wraps
  `hook.intercept` itself so every method of an interceptor a plugin adds
  afterward (`call`/`tap`/`loop`/`result`/`done`/`error`/`register`) is
  guarded the same way a tap is — including `done`/`error`, which tapable
  invokes from a continuation no caller-side try/catch can see. The `for(name)`
  wrapper turns a throw into the load error above, attributed to the tap's or
  interceptor's owner. Interceptor methods must be synchronous: tapable ignores
  their return value (except `register`'s), so an `async` method's rejection is
  logged at runtime and fails loading under `for(name)`, and an `async`
  `register` leaves the tap unchanged even when it resolves to a modified tap.
  A synchronous `register` result of `undefined` also leaves the original tap
  unchanged, including when an interceptor is installed after existing taps;
  explicit tap replacements and the original tap owner's attribution remain.
  No call site (`Dispatchers.get`, TeamService announcement,
  `composeLaunchDraft`, api publication) needs its own catch: every hook runs
  with plain `hook.call` / `hook.promise`. Isolation belongs to the hook
  object and covers both taps and interceptors, without a separate
  announcement callback.
- Runtime hooks:
  - `SyncHook` taps (`dispatcher`, `team`, `stop`): a throw is logged with the
    owning plugin and skipped; lower-level taps it registered before throwing
    stay. A tap's `fn` may be `async` even though the hook is sync (nothing
    stops a plugin passing one to `.tap`); a returned thenable is watched the
    same way a throw is, logged and skipped, never left to reject unhandled.
  - Launch hooks (`launch`, `leaderLaunch`, `teammateLaunch`, owned by
    `/packages/dreamux/src/plugin/launch-draft.ts`): each tap writes into its
    own empty sub-draft, merged only after the tap resolves and its
    `skillSources` pass the skill fence, its `mcpServers` pass catalog
    validation (including rejecting top-level `anyOf`/`oneOf`/`allOf`
    combinators on `inputSchema`), and
    `suppressDefaultMemberChannel` / `onAccepted` pass type validation. A
    rejection, collision, or fence violation drops that tap's instructions,
    skill sources, MCP servers, `suppressDefaultMemberChannel`, and
    `onAccepted` together and is logged; launch continues. The required roots
    (built-in roots, and a TeamLeader identity's persisted roots) are
    canonicalized once per launch, outside any tap's attribution, the first
    time a tap adds a skill root, and every later `accept` reuses that result
    instead of re-touching the filesystem for them — so a required root that
    turns unreadable partway through a launch is never misattributed to
    whichever plugin's tap happens to run next. If one is unreadable, that is
    logged once naming the root, and plugin skill roots are skipped for this
    launch while accepted taps — including skill-only taps as well as merged
    plugin instructions and MCP servers — still invoke `onAccepted`. Accepted `onAccepted` callbacks are
    queued and invoked once by `ComposedLaunchDraft.commitAccepted()` only
    after Core commits the constructed agent or applied launch refresh. The
    hook itself is only ever handed an opaque `LaunchDraft` object, never the
    accumulator that holds the fenced state: a plugin's own interceptor on a
    launch hook sees that same opaque object and cannot reach the fence or the
    accumulated draft, so it cannot push a skill root or MCP server that skips
    validation.
  - `leaderInput` (`AsyncSeriesHook<[TeamLeaderInputContext]>`, owned by
    `/packages/dreamux/src/plugin/hooks.ts`): each tap receives its own
    isolated `{ origin, text, refreshLaunch: false }` context. A throw,
    rejection, or non-boolean `refreshLaunch` mutation is logged with the
    owning plugin and skipped; only healthy taps resolving with
    `refreshLaunch === true` request a launch refresh.
  - `createTeam` (`AsyncSeriesWaterfallHook`): a throwing or rejecting tap is
    logged with its owner and the chain keeps the value it already had — the
    failing tap's own change is dropped, never the whole `team.create` call.
    `undefined` from a tap means unchanged, tapable's own waterfall
    convention.

## Launch Draft Composition

A `LaunchDraft` starts empty: built-in prompts, skill roots, and MCP servers
are not in it, so a plugin can only append, by structure rather than by
validation. Every accepted `PluginMcpServer` uses the unified `McpToolResult`
contract (`/packages/dreamux-types/src/mcp.ts`, `{ ok: true, value, text? } | { ok: false, message }`) and is wrapped under the caller's admission guard by
`/packages/dreamux/src/service/mcp/plugin-delegates.ts` (which validates every
adapted result through `assertDelegateResult` inside `McpLeaseRegistry.invoke`).

- Dispatcher: `systemPrompt.replace = [base, ...instructions].join('\n\n')` and
  `systemPrompt.append = [append, ...instructions]`. Both forms carry the
  plugin text because Codex reads only `replace` and Claude Code only
  `append` (see [provider runtime](provider-runtime.md#system-prompt)). Plugin
  skill sources follow the bundled `dispatcher` and `shared` roots, and plugin
  MCP servers follow built-in channel, team, teammate, and cron delegates.
- TeamLeader: `append = [role, MCP map, workspace sentence, ...instructions,
  identity prompt]`; the per-Team identity prompt stays last as the most
  specific statement of who the leader is. Plugin skill sources follow the
  required and identity roots, and plugin MCP servers follow built-in channel,
  team, teammate, and cron delegates (guarded by `admitLeaderTools` +
  `assertOpen`).
- TeamMate: `append = [membership sentence (Team-scoped only), operation
  append, ...instructions, identity prompt]` (`teammateSystemPromptOptions`,
  `/packages/dreamux/src/service/agent/system-prompt.ts`) — same relative
  order as the TeamLeader: built-ins first, plugin instructions next, the
  per-entity identity prompt last. Plugin skill sources follow
  `identity.skill_sources`, the only required root a TeamMate has. For an
  ordinary TeamMate, setting `suppressDefaultMemberChannel = true` omits the
  built-in `teammate` MCP server, the default owner-messaging prompt sentence,
  and both native and requested completion pushback to the owner (across spawn
  and reopen) while preserving accepted plugin MCP servers. Locked Workflow
  TeamMates (`createLocked`) omit the built-in `teammate` MCP server while
  keeping `teammateLaunch` `instructions`, `skillSources`, and plugin
  `mcpServers` available to plugins that opt in (Swarm itself excludes Workflow
  agents via `swarm.json`).

## Built-in Bootstrap Plugin

`@excitedjs/dreamux-plugin-bootstrap` (`builtin:bootstrap`, published and
bundled with `@excitedjs/dreamux`, opt-in via `plugins[]`). Per Dispatcher, it
reads `<cwd>/.workspace/identity.md`, `user.md`, and optional `memory.md`:

- `launch`: when both `identity.md` and `user.md` exist → remove
  `.workspace/bootstrap.md` if present, add the rendered profile plus personal
  memory guidance (including `memory.md` content when non-empty). Otherwise
  create `.workspace/` if needed, write the guide to `.workspace/bootstrap.md`,
  add the guide, and still append rendered `memory.md` if it exists and is
  non-empty. Missing `memory.md` never triggers `bootstrap.md`.
- `leaderLaunch` (`dispatcher.hooks.team`): not tapped. TeamLeaders receive
  nothing from `builtin:bootstrap` and rely on their runtime provider's own
  memory system.
- `teammateLaunch`: not tapped. Ordinary TeamMates receive nothing.

A missing file is the normal branch; any other IO error propagates and core
skips that tap. `.workspace/` gets its self-ignoring `.gitignore` only when core
first creates a managed worktree, so before that the files can appear as
untracked in a git-backed Dispatcher cwd.

## External Swarm Plugin

`@excitedjs/dreamux-plugin-swarm` (`npm:@excitedjs/dreamux-plugin-swarm`,
published separately from `/packages/plugins/swarm/`, opt-in via `plugins[]`)
compiles strictly against `@excitedjs/dreamux-types` and registers no providers.
It taps `dispatcher.hooks.team`, two split `dispatcher.hooks.teammateLaunch`
taps (`swarm-isolation` and `swarm-tools`, so default-channel suppression stays
fail-closed even on `'swarm'` MCP name collision while non-Swarm and Workflow
TeamMates are left untouched), and `dispatcher.hooks.stop`,
and publishes a read-only `DreamuxPluginApis['swarm']` event stream emitting
deep-frozen `board.posted`, `member.updated`, and `plan.updated` snapshots:

- Inactive Teams incur zero Swarm prompt, skill, MCP, or disk overhead.
- `team.hooks.leaderInput` activates a Team on whole-word `swarm it` from
  `'channel'` or `'dispatcher'` origins only (ignoring `'member'`, `'cron'`,
  and `'plugin'`), persists `state/plugins/swarm/<dispatcherId>/<teamId>/swarm.json`,
  and requests `refreshLaunch = true` (also recovering persisted-active Teams
  if `/stop` canceled an earlier refresh before `leaderLaunch` committed).
- `team.hooks.leaderLaunch` contributes the `swarm` MCP server (`swarm`,
  `post_message`, `read_board`), bundled `skills/swarm/SKILL.md`, and
  coordinator prompt, starting its zero-token `StallWatchdog` only inside
  post-commit `draft.onAccepted`.
- Workers are Core TeamMates with `suppressDefaultMemberChannel = true`, scoped
  Swarm MCP tools, `workspace: 'inherit' | 'share'` (Core managed worktrees),
  and `@mention` doorbell wakeups (without passing synthetic `sourceId` keys
  into Core's `AdmissionLedger`).
- Internal layout is an acyclic 11-module DAG (`types`, `mentions`, `plan`,
  `store`, `channels`, `roster`, `board`, `watchdog`, `coordinator`, `mcp`,
  `index`) with bounded in-memory board caching (512 entries), streaming cold
  `board.jsonl` load (`FileHandle.read` chunked `0x0a` scanning with `O(1)`
  in-place `appendFile('\n')` / `truncate` EOF repair), early-stopping async
  `forEachBoardEntry` cold reads, `WatchdogEpochView` 5-step stall check
  (`O(1)` zero-disk pre-check → `listCoreMembers()` → single streaming
  `evaluateStallCandidate` pass returning `{ headSeq, stateVersion, alert }` →
  refresh `listCoreMembers()` outside `store.withLock` → synchronous `O(1)`
  `headSeq` + in-memory `SwarmStore.stateVersion` (incremented on
  `ensureStateLoaded()` and `saveState()`, zero new persisted `v1` fields),
  busyness, and target-liveness re-check + append inside `withLock`), unified
  `publishBoardEntry` guaranteeing post-append `board.posted` emission and
  doorbell delivery across `post_message` and watchdog even if `saveState()`
  fails, prototype-safe `Object.hasOwn` lookups, partial-success unexpected
  error logging in `roster.ts`, and `SwarmDomainError` separation so unexpected
  IO/runtime errors propagate to Core's MCP error log.

## Feishu As A Plugin

The Feishu channel is the always-loaded built-in plugin `feishu`: it
contributes the `feishu` channel provider (so `builtin:feishu` resolves as
before) and publishes an api whose `extensions.register` lets another plugin
add tools, card actions, and a per-instance lifecycle to every Feishu channel.
The extension surface is owned by [channel](channel.md#feishu-extensions).
Its shared `FeishuExtensionRegistry` receives the plugin state directory during
`server` and derives each extension's state root. The directory no longer
travels through provider and session constructors as a nullable supplier.
The registry and provider still exist at contribution time, before `server`;
sessions consume the directory only when initializing a registered extension.

History: [/.agents/tasks/architecture/README.md](/.agents/tasks/architecture/README.md)

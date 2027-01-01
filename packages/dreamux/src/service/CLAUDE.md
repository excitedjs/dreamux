# service/

The Dispatcher Service module: the real entity the server launches per
dispatcher. It holds the dispatcher agent and orchestrates everything below it.
`server.ts` is wiring only — all per-dispatcher orchestration lives here.

One service class per file or directory; a class with helpers gets a directory
whose `index.ts` is the class and whose siblings are its helpers.
Core has no aggregate service facade. Every caller imports a class, function
or type from its defining module. This is the package-wide re-export ban
(`packages/eslint-config/index.js`'s `withPackageEntryOnlyReexports`), with no
core entry-file or inline forwarding exemptions.

## Collections and Services

The layout is symmetric on purpose, and the two halves own different things:

- A **Collection** owns its store, its factory, lookup/list, the instances this
  process holds, materialization dedup, and exact-instance eviction. It does
  not own an entity's lifecycle.
- A **Service** owns exactly one entity: its record or identity, its
  operations, its runtime-backed work, and its close.

`Dispatchers` → `DispatcherService` → (`TeamCollection` → `TeamService`,
`TeammateCollection` → `AgentService`) is that pattern at every level.
`AgentService` carries that name rather than `TeammateService` because the
same class is also the dispatcher agent and a Team's leader, each built
outside any Collection. A Team's members are the same pair again, scoped to
the Team.

## What goes where

- **`dispatchers/`** — the process-level `Dispatchers` collection: a factory
  plus cache over per-dispatcher `DispatcherService` aggregates, its Commands,
  and its errors. Its `commands.ts` owns the whole Dispatcher namespace:
  enumeration and status plus the addressed Dispatcher Agent's own
  `dispatcher.submit` / `dispatcher.interrupt`. There is no start/stop Command:
  every configured, enabled Dispatcher starts when the daemon starts, and
  nothing stops one independently while the process is up. `Dispatchers.start()`
  is the one call `Server.start()` issues to bring every enabled dispatcher up
  — sequential, log-and-continue per dispatcher, the counterpart of
  `Dispatchers.shutdown()`'s aggregate-and-throw. A Team Command names exactly one
  Team; neither namespace addresses the other's recipient. It owns no teammate/team/channel state; each
  `DispatcherService` builds and owns its own object graph. Shutdown closes the
  factory admission before sweeping the existing aggregates, so no dispatcher
  can materialize after the sweep snapshot.
- **`server.ts` + `admin/socket.ts`** — the process admission boundary. Admin
  requests execute through `Server.admitAdminRequest()`; shutdown closes that
  admission and publishes every materialized dispatcher fence before draining
  accepted requests, then shuts down dispatchers and the socket. A request
  racing the fence gets `ServerShuttingDownError`.
- **`dispatcher-service/index.ts`** — one dispatcher-local aggregate. It has no
  per-verb Team/Channel/Agent pass-through methods: `readonly teams`
  (`TeamsPort`), `readonly teammates` (`TeammateOps`), `readonly channels`
  (`ChannelService`), `readonly scheduler` (`SchedulerCommands`), and
  `readonly dispatcherAgent` (`DispatcherAgent`) are exposed directly, and
  every caller (Commands, MCP delegates) reaches the owning port itself
  instead of a forwarding method per verb — `submitInput`/`interruptAgent`
  compose the dispatcher's own admission around `dispatcherAgent.mustAgent()`
  rather than hiding it behind a private accessor, and the read-only
  `dispatcherAgent.status()` (`dispatchers/index.ts`'s `summarize`/`status`)
  reaches it the same way. `workspace()` resolves the dispatcher's own
  default cwd directly through `ensureDispatcherWorkspace` — kept on the
  aggregate, not folded into `teams`/`teammates`, because both the TeamMate
  and Team Command/MCP surfaces read it. It _has
  an_ agent: `agent.ts`'s `DispatcherAgent` is its one agent owner, covering
  dispatcher-root identity ensure, construction as a contained `AgentService`
  through the per-dispatcher `AgentServiceFactory`, the one `mustAgent()`
  accessor, lazy activation with resume-notice injection (consuming the
  restart marker owned by `restart-intent.ts`), and the one runtime-status
  projection (`status()`, speaking `AgentRuntimeStatus` directly) that
  `dispatcher.status`/`dispatcher.list` both read through — structurally
  outside the `teammate/` collection so read chokepoints never enumerate it.
  The Agent holder assembles its MCP delegates during build, after channels
  initialize. Each Team assembles its own leader delegates from its held
  children after the `leaderLaunch` hook, without resolving back through the
  Team collection. The aggregate keeps `restart-intent.ts` (issue #78's restart
  marker, a plain constructor value `server.ts` loads once before any
  `Dispatchers`/`DispatcherService` exists —
  there is no setter). Its dispatcher-scoped Workflow scope is a plain
  `WorkflowService` (`workflow-service/index.ts`) constructed directly in the
  aggregate's own constructor, the same way `SchedulerService` is: there is no
  separate Workflow-owning wrapper class, and `get workflows()` exposes it
  directly — `WorkflowService` takes this dispatcher's work fence at
  construction and fences `run`/`status`/`stop`/`list` itself, the same shape
  `SchedulerService` fences its own verbs.
  `platform/work-fence.ts` owns the one permanent dispatcher acceptance flag
  and admitted-work drain. It is constructed before all consumers; the
  lifecycle orchestrates start/close using it, and services query or admit
  through that actual owner. `lifecycle.ts`'s `DispatcherLifecycle` owns start
  single-flight and the one retryable terminal close. A failed `start()` reuses
  that close; no restart follows it. Its prepare
  and start sequencing is one `try` block covering every step from the
  channel-runnable assertion on — the constructor already resolved this
  dispatcher's config, so there is no row lookup left to fail inside
  `start()` — so a shape failure this early (an unrunnable channel provider)
  closes the same way a failure deeper in startup does, instead of leaving
  the dispatcher stuck admitting work it never finished starting.
  `lifecycle.ts` opens and closes every
  Team's admissions with one call each — `teams.startAdmissions()` (recover
  every Team's Workflow records, open Workflow admission, and arm its
  scheduler) and `teams.stopAdmissions()` (close Workflow admission and
  disarm the scheduler) — because a Team's own Workflow and scheduler
  admission always open and close together; `TeamService` composes both
  behind the one verb instead of a caller sequencing two. Closing stops every runtime it can reach, waits for every
  already-admitted operation to settle, then repeats the same runtime sweep
  once more before releasing channels. The first pass runs before the drain,
  not after: an admitted `send`/`spawn` can be sitting inside a runtime start
  with no timeout of its own (codex `thread/start` is one such call), so a
  drain that ran first would wait on exactly the runtime the sweep exists to
  kill — stopping the runtime first is what tears down its RPC client and
  rejects that pending start, which is what lets the drain converge. The
  second pass, after the drain, catches a pre-fence admission that only
  reaches its own runtime start (or, since `stopForHost()` fences an entity's
  admission only for its own convergence and never moves its phase, a revived
  runtime) after the first pass already passed it by; every step it repeats is
  idempotent, so nothing is lost when there was nothing left to catch.
  `TeammateCollection`'s and `TeamCollection`'s own entity-construction paths
  separately self-close against `isClosing()` the instant they register a
  brand-new entity — a different gap (a new entity's first submission) than
  the one the two-pass runtime sweep covers, not a substitute for it. Ordinary
  start leaves the dispatcher runtime dormant; unbound channel inbound,
  dispatcher cron, or an explicit resume notice lazy-starts it.
- **`channel-service/`** — `index.ts`'s `ChannelService` is the single owner of
  the dispatcher's whole channel lifecycle: the runnable-channel shape guard,
  build, the per-session initialize/start sequencing, the Core-port-lease
  tracking that fences a session's Command admission, close (collecting and
  reporting every session's close failure instead of swallowing it), the
  public inventory read, and the Channel MCP delegate assembly — one
  `Map<channel_id, {instance, portLease, live}>` behind all of it, with each
  channel's provider resolved from the catalog at most once. `mcp-delegate.ts`
  (the per-channel MCP builder `ChannelService` calls) and `core-port.ts` (the
  in-process `invoke` + event port a Channel session is given) are its only
  siblings. There is no binding table and no route owner here: a Channel
  decides where a message goes and says so by naming a Team, so Core neither
  stores that decision nor reconstructs it, and nothing here resolves a target
  or authorizes an egress. An instance is published as live only after
  provider start succeeds.
  The CLI channel logger factory is passed unchanged to `build`, which calls
  it before creating sessions. Addressing a disabled dispatcher does not
  allocate its channel log. Workflow logging retains its separate, eager
  dispatcher-construction boundary.
  `commands.ts` owns `channel.list`, which reads public Channel metadata through
  `ChannelService.list()`: configured id, provider ref, opaque
  identity (empty when absent), and live status, in configuration order. The
  command also works for stopped dispatchers without starting sessions; it never
  returns provider configuration. Callers use the admin socket or the Channel's
  in-process `invoke` port only; there is no public CLI wrapper, since that
  surface is reserved for host lifecycle operations. The shared output DTO is
  `ChannelMetadata` in `channel-service/index.ts`.
- **`team/`** — one directory, files ordered by R7's declared direction: store
  → service → collection. Two `.dependency-cruiser.cjs` rules enforce that
  direction at error severity — a store-tier file never imports a service- or
  collection-tier file, and a service-tier file never imports a
  collection-tier file. The store tier (`types.ts`, `requests.ts`,
  `create-request.ts`, `store.ts`, `errors.ts`) is `TeamRecord`'s persisted
  shape, `team.create` replay bounds, and the durable `TeamStore` itself — one
  `TransactionalStore<TeamRecord | null>` per existing or held Team id (an
  ownerless lookup of a name with no record answers from the file and keeps
  no store), holding no
  event-publish responsibility of its own. The service tier (`leader.ts`,
  `leader-mcp.ts`, `plugin-port.ts`, `roster.ts`, `team-summary.ts`,
  `worktree.ts`, `service.ts`) is `TeamService`, the single per-Team entity:
  its constructor builds its Team-scoped `TeammateCollection` (binding `'member'`
  leader-input origin), Workflows, scheduler (binding `'cron'`), `TeamWorktree`
  (`worktree.ts`), and `TeamRoster` (`roster.ts`, subscribing to
  `teammates.events` in its constructor per R71). `plugin-port.ts` owns
  `createTeamPluginHooks` and `createTeamPluginMembersPort`; leader completion
  preparation (reusing `unsupportedPreparedCompletion` from
  `completion-router/index.ts`), leader build/event wiring, and `submitLeader`
  live directly on `TeamService`. `createNew` fires `dispatcher.hooks.team`
  only after `record.create` commits, and `rebuild` runs `seedMembers()`,
  `openTeamLeader()`, and `workflowService.recover()` before
  `dispatcher.hooks.team` and leader build (settling `closed` on post-handoff
  failure). Creation/rebuild prepare the leader identity, publish or seed the
  roster, then build the contained TeamLeader with `leader.ts`'s role options
  and tools (committing `onAccepted` only after the leader is built). A
  `cron.create`/`.update`/`.delete` and member/Workflow work receive the
  Team itself as their fence: Team check first, then dispatcher admission.
  Leader submit, interrupt, and prepared completion use the Team-only check.
  Leader channel tools enter dispatcher admission, check committed closed,
  then check Team closing before invoking the channel. Leader dissolve uses
  the same admission and committed-closed check; only an admitted request may
  join an existing dissolve. `TeamService` owns its roster and publishes
  derived `team.state` after observing committed Agent state. The Agent factory
  publishes the preceding `teammate.state`. The Team itself is the stable
  completion recipient
  and FIFO key. It also owns its write-closed-then-destroy-children
  dissolve sequence (R62: worktree precheck over the Team's checkout and every
  member checkout; cancel and await an unfinished Team checkout creation;
  write `closed`; destroy every child service in turn, that is Workflows,
  scheduler, members (`closeAll`), and leader, aggregating failures; only then
  reclaim every closed member's remaining checkout with the dissolve's `force`
  (`reclaimWorktrees`) and settle the Team's own checkout; a failure after the
  `closed` write is logged, never rolled back), the abandoned-creation cleanup
  (the same destroy routine and post-destroy reclaim without `force`, reached
  after abandonment's own `closed` write), and the
  host sweep. The module-level `settleTeamWorktreeCleanup` accepts the loaded
  Team record handle and worktree manager; live dissolve, abandonment, the
  first-turn recovery of an interrupted creation, and the collection's
  background recovery sweep all call it. A closed Team still owes a reclaim
  while its worktree reads `cleanup-pending` or `preparing`
  (`owesTeamWorktreeCleanup`), and its record owner is retained until that
  settles. A retained-error leaves cleanup pending without writing a second
  fact. A Team record is published with its managed worktree fact saying
  `deleted` (no checkout yet); `materializeWorktree` creates the checkout,
  joined by every caller while in flight, from `startCreated` before the
  leader runtime starts and from `submitInput` for a Team rebuilt from an
  interrupted creation (rebuild itself runs no Git). `startCreated` checks the
  dispatcher fence itself so a shutdown after publication abandons the
  creation. Dissolve and the host stop cancel and await it. Dissolve and
  abandoned creation build their closed record with the one
  `closedTeamRecordPatch`, which leaves `preparing` as it is. Child destruction takes the held
  TeamLeader directly rather than through a leader-holder callback — the Team
  holds its leader for its whole life once `createNew`/`rebuild` succeed, so
  there is no lazy rebuild path.
  Its retirement broadcast is `readonly closed: Promise<TeamClosedFact | null>`,
  resolved with `TeamClosedFact` once a durable dissolve's (or durable
  abandonment's) destroy pass has run, succeeded or not — not at the moment the
  `closed` record itself lands — or with `null` via `retireUnclosed()` when
  discarding an unclosed instance on failed abandonment/rebuild, so a host stop
  racing a dissolve still finds the Team live while its children are mid-destroy
  and no `closed_at` is fabricated; `TeamCollection` awaits it directly
  (`service.closed.then(() => this.evict(...))`) instead of holding a
  subscription. `teams-port.ts` (the `TeamsPort` interface) sits at
  this same tier, depending only on modules outside `team/`, never on the
  collection tier below. `leader-mcp.ts` is the service-tier descriptor for
  the held Team's `status`, `report` (upward peer mail to its
  owning Dispatcher through `TeamDispatcherRecipient`, crossing `admitTeam`
  once and the Dispatcher fence once), and `dissolve` operations; collection
  `mcp.ts` serves dispatcher Team operations (`create`, `send`, `list`,
  `status`, `last`, `history`, `dissolve`). `worktree.ts` owns `TeamWorktree`
  (materialization, cancellation, dissolve precheck, and post-destroy reclaim)
  alongside `settleTeamWorktreeCleanup` and `closedTeamRecordPatch`.
  The member collection binds `{ id, workspace }` once for a Team, or `null`
  for dispatcher members. Ordinary and Workflow creation both use that scope.
  A member that omits `repo` records a reuse-cwd loan of the Team directory
  and never reclaims the Team checkout; a member that asks for a managed
  worktree owns its own checkout on its own identity. The collection tier
  (`index.ts`, `commands.ts`, `mcp.ts`) is
  `TeamCollection`: one materialization cache (construction dedup,
  live-instance eviction, and the closed-Team worktree recovery sweep) plus a
  private not-materialized Team list/summary/history projection and the Team
  Commands and MCP delegate.
  `TeamCollection` implements `TeamsPort` directly. Admin operations enter
  dispatcher admission and then open the addressed Team; its submit and
  interrupt perform the Team check. The admin scheduler lookup remains a real
  per-command lookup. Leader tools hold their actual children, with no
  `leaderScope` or `runForLeader` lookup. `record.json` keeps its shape and
  field meanings.
  Construction registers the candidate synchronously, then acquires its record
  once; an occupied record returns before workspace preparation. The same hold
  covers publication through the canonical transactional queue and transfers to
  the service, or drains and releases on failure. Inventory skips directory
  names outside the existing Team ID/reserved-name contract before reading;
  direct invalid-name requests still fail.
  Leader tools use the actual Team's `admitLeaderTools(operation)` at the former
  lookup point: dispatcher admission, then the Team's committed closed fact.
  Cron/member/Workflow adapters retrieve their child in that short operation;
  child methods subsequently enter Team then dispatcher admission. Dissolve
  and channel tools instead admit their complete request. This access check
  matters while the leader's MCP lease remains live during earlier children
  teardown; it does not resolve the Team by id.
- **`agent/` + `completion-router/`** — `agent/` is one directory, files
  ordered by R7's declared direction rather than by the class-plus-helpers
  rule above: store → service → collection. Two
  `.dependency-cruiser.cjs` rules enforce that direction at error severity —
  a store-tier file never imports a service- or collection-tier file, and a
  service-tier file never imports a collection-tier file. The store tier
  (`identity.ts`, `store.ts`, `runtime-state.ts`, `activity.ts`,
  `records.ts`, `requests.ts`, `runtime-id.ts`, `types.ts`) is neutral
  identity/activity/runtime-state persistence, history-query reading, and the
  directory's data types; it is never under a Collection, and its
  `AgentIdentityStore` / `AgentEntityCollectionStore` are constructed nowhere
  outside `agent/` (R63: an Agent is a directory to its parents).
  `AgentNameRegistry`, also declared in this tier, is the one exception: it is
  dispatcher-global rather than per-entity, so `dispatcher-service/index.ts`
  builds it directly. `team/service.ts` and `dispatcher-service/` reach the Team leader's
  and the dispatcher agent's identity only through the service tier's
  `AgentServiceFactory` (`create`/`open`/`upsert`, each binding and
  reading/writing its own `AgentIdentityStore` internally and handing back a
  small `UnbuiltAgent` construction handle, never the store) or, for a reader that must answer
  without constructing an entity, the stateless `readAgentIdentity()` /
  `agentCollectionMemberCount()` snapshot reads `store.ts` exports for that
  purpose. It sits inside `.dependency-cruiser.cjs`'s
  `service-primitives` layer rather than a separate `service/agent/` layer,
  alongside `worktree/`/`mcp/`/`dispatcher-core-events/` — it is the same
  neutral kernel those directories read, not a tier ranked ahead of or behind
  them. The service tier (`runtime-generation.ts`, `launch-refresh.ts`,
  `display-stream.ts`, `turn.ts`, `admission.ts`, `submission.ts`,
  `channel-submission.ts`, `completion-renderer.ts`, `completion-reporter.ts`,
  `factory.ts`, `service.ts`, `service-types.ts`) is `AgentService` — named
  for the entity rather than for `TeammateCollection`, because the same class
  also serves as the dispatcher agent and a Team's leader. It owns one
  identity, its process-local Workflow lock, its runtime, session-preserving
  launch refresh (`LaunchRefreshGate`), its display stream
  (`AgentDisplayStream`), its canonical Turn objects, outgoing
  report tracking (`AgentCompletionReporter`), terminal outcome/delivery
  convergence, and idempotent logical
  close; its retirement broadcast is `readonly closed: Promise<TeammateClosedFact>`,
  resolved once on close, and it
  is constructed per-entity by `AgentServiceFactory`, the per-dispatcher
  factory that owns the shared `AdmissionLedger` and binds the live config
  reader, provider catalog, projection, worktree manager, completion policy,
  and logger once. Create/open/upsert bind location and role before committing
  or reading; their construction handle builds from plain options after the
  caller consumes the identity. It also closes unmaterialized members without
  launch hooks. There is no sibling worktree occupancy read: managed paths
  derive from dispatcher-global names, and `materialize` refuses a path that
  already exists or that Git already lists.

  `AgentIdentityStore.committed` emits create/upsert after successful writes
  and status-changing updates from the transactional after-commit hook. Reads
  emit nothing. The factory installs the first listener to publish Agent state;
  held Agents emit to their collections and Team leaders emit to their Team.
  Initial create and record-only close aggregates run in the immediate awaited
  continuation, before launch hooks or operation return. Restore seeds silently.
  Each emitter belongs to that store/Agent graph; no global subscription retains
  retired instances or changes Channel event demand.

  Submissions carry a recipient value. `AgentService` observes their selected
  settlements, reads eligibility and enters the completion policy in that reaction.
  `EntityTurn` keeps only the receipt ID and settled Promise (`retainedTurns` tracks unsettled turns). Workflow holds a
  nullable recipient with its existing stop reservation rule. Dispatcher
  recipients are queried from the holder at the original call site, so a
  disabled dispatcher still fails before a child can run without a recipient. `channel-submission.ts` (the
  Channel-facing submission reader) sits in this tier because it needs
  `submission.ts`, not the store or collection tier. The collection tier
  (`index.ts`, `commands.ts`, `launch-options.ts`, `mcp.ts`, `system-prompt.ts`, `errors.ts`) is
  `TeammateCollection`: it
  constructs, subscribes to, caches, resolves, and reads ordinary-TeamMate
  entities only — never the dispatcher agent or a Team's leader — and owns
  the Team-scoped bulk member shutdown a dissolve needs, one scope-neutral
  `stop()` shared with a host stop plus the Team-only `closeAll(note)` that
  closes every held member through the Agent's own close and marks every
  never-built member closed through the factory's `UnbuiltAgent` construction
  handle, the Team-only `reclaimWorktrees(force)` the dissolve runs after the
  leader stopped (each member opened by name inside its own failure boundary),
  and the Team-only `assessWorktrees()` the dissolve precheck reads, all
  declared directly in `index.ts` (no separate bulk-close file). A closed
  record resolves to its `UnbuiltAgent`, so `send` reopens it without a
  second identity read; `close` on an already-closed member stays a pure
  record read and never reclaims, so it cannot race that reopen. It
  does not own an entity's close state machine. `identity.json` keeps its
  schema and field meanings. `completion-router/` keeps no Turn registry or
  terminal cache; it reads the dispatcher fence before queueing delivery and
  never retracts a delivery already queued.

  Ordinary-member communication is shared by both owner compositions:
  `agent/member-mcp.ts` holds the member send/list catalog and its owner
  interface over a structural view of the actual Team/Dispatcher service, and
  `agent/mcp.ts` forwards a member scope to that delegate. Each owner lazily describes its contained
  conversational agent and exposes its existing fenced `submitInput`; the
  collection resolves peers and binds sender attributes. Ordinary construction
  installs tools and a stable native-report recipient; locked Workflow
  construction installs neither. `RuntimeGeneration` leases the neutral result
  sink and invokes its Agent owner directly. `AgentService` queues observed
  normal/failed native results immediately through the existing completion
  policy. It owns both native and requested report mapping and one `InFlightWork`
  set for all started reports, independent of retiring accepted-input records.
  Close/host stop proves accepted inputs selected an outcome and joins reports,
  surfacing an owned report rejection even after its input retired. Native
  eligibility is selected at publication; requested eligibility and aggregate
  policy queue entry at settlement reaction, removing the old extra Promise hop.
  Bound settlement folds with that same completion object. Managed leaders have
  only explicit request reply recipients; no member report recurses upstream. Activity remains
  display-only, owner roles retain their existing reporting scope, and no state
  or configuration schema changes.

- **`worktree/`** — `WorktreeManager` (default work dir, reuse-cwd, and managed
  modes), repository-root `.dreamux-worktree.json` post-checkout setup script
  execution (`setup.ts`), the foreground command runner both
  `git worktree add` and the foreground setup script run through
  (`foreground.ts`, over `@excitedjs/dreamux-utils` `SupervisedChild`: a clean
  exit awaits `detach()` so a setup script's daemonized descendants survive
  across platforms; a failed or cancelled run stops the whole tree, and a stop
  that cannot prove termination raises `WorktreeTerminationUnproven`),
  workspace resolution, and the
  repository-request reader that says what a caller may ask for a working
  directory. `prepare()` only computes and validates a managed spec, returned
  with `cleanup_state: "deleted"`; a pathless Team-member request resolves a
  new branch's `base_ref` (default `HEAD`) in the Team directory.
  `materialize(owner, signal, persist)` refuses a path that exists (`lstat`)
  or that Git lists, persists `preparing`, runs the add and the foreground
  setup, and persists `managed-active`; any failure or cancellation after
  proven termination reclaims and persists `deleted`, and unproven termination
  leaves `preparing`. `cleanup()` is the one reclaim and the only reader of
  `preparing`: it removes, with Git only, any registration at the recorded
  path (including one a killed add left detached and `locked initializing`),
  regardless of `force` or `keep`; `deleted` is
  terminal and owns nothing. Creation and reopen share `materialize`
  (`TeamService.materializeWorktree` for a Team,
  `RuntimeGeneration.startFromRecord` for a member, which first reclaims a
  `preparing` record and re-derives the spec from current configuration, and
  whose `stopRuntime` aborts it); close, dissolve, failed creation, and
  startup recovery share `cleanup`.
- **`scheduler/`** — one directory, the per-domain template plus two
  scheduler-specific files. `index.ts` is `SchedulerService`, implementing
  `SchedulerCommands` directly (no `.commands` adapter object): it owns the
  timers, `fireSeq` (the per-fire counter feeding `sourceId`) and
  `lifecycleGeneration` (the stop/start epoch a stale timer callback checks
  before acting), the pure `advanceJob` recompute and the one impure `rearm`
  it feeds, and the lifecycle verbs (`start`/`stop`/`destroy`). `SchedulerService`
  builds its own `CronJobStore` from a `cronJobsPath` its owner passes at
  construction (R60: a scheduler owns its cron store, the same way an Agent
  owns its identity); no owner holds that instance. `destroy()` is `stop()`
  plus deleting its own store file — the one Team-dissolve-driven verb this
  service exposes to its owner, not a step `team/` reaches into the store to
  perform itself. Deleting the persisted cron store file is therefore a
  `SchedulerService` lifecycle verb, never a step another module performs on
  a `CronJobStore` it was handed.
  `requests.ts` holds the request readers (`cronCreateRequest`,
  `cronUpdateRequest`, `cronJobIdParam`) and the result projections
  (`cronJobResult`) shared by mutation Commands and MCP tools. `cronListResult`
  remains the full Command view; compact MCP inventory belongs to `mcp.ts`
  (see the scheduled-work KB).
  `commands.ts` declares the `scheduler.cron.*` Commands; `mcp.ts` is the cron
  MCP delegate; `errors.ts` holds `CronJobNotFoundError`. `types.ts` holds the
  domain types (`CronJob`/`CronJobAction`/`CronPromptAgentAction`/
  `CronJobCreateInput`/`CronJobUpdateInput`), the request/result interfaces,
  and `SchedulerCommands` — no codecs. `SchedulerServiceOptions` (a
  constructor-options bag configuring one concrete `SchedulerService` — a cron
  store path, an owner fence, and a submission recipient — not a data type) is
  declared in `index.ts` beside the `SchedulerService` it configures. The two
  scheduler-specific files: `store.ts` (`CronJobStore` plus
  `detectLegacyCronJobStore` — persistence only, no domain types) and
  `cron-validation.ts` (the shared cron-expression/timezone rule set both
  `create` and `update` validate against). A Team-scoped cron mutation is
  fenced by the actual Team's `admit` method ahead of dispatcher admission,
  not by a separate
  Team-scoped wrapper — see the `team/` bullet above. This directory's
  persisted `cron-jobs.json` shape, field meanings, and owner are unchanged, so no
  `packages/dreamux/skills/dispatcher/dreamux-maintenance/` update accompanies
  it.
- **`workflow-service/`, `dispatcher-core-events/`, `mcp/`** —
  Workflow runs (`workflow-service/`: `index.ts`'s `WorkflowService`
  collection over each live run's `run.ts` (which owns the run's terminal
  task and the Workflow agent system prompt directly), its `journal.ts`
  (durability: `create`/`ensureAgentResult`/`ensureTerminal`/`recover`),
  `store.ts`, the forked runner (`runner.ts`, `runner-process.ts`,
  `script-compiler.ts`), the IPC codec (`protocol.ts`), `semaphore.ts`,
  `mcp.ts` (the four Workflow tools — `workflow_run`/`workflow_status`/
  `workflow_stop`/`workflow_list` — composed onto the TeamMate MCP server,
  since Workflow has no MCP server of its own), and
  `limits.ts`/`requests.ts`/`commands.ts`/`errors.ts`/`types.ts` support), the
  Core event publisher plus `conversation-projection.ts` (the display-only
  stream of one Agent's conversation: input and activity facts, keyed on the
  Agent and never on a submission), and the shared MCP
  lease/projection/plugin-delegate helpers (`leases.ts`, `plugin-delegates.ts`,
  `projection.ts`) each delegate builds on (pure catalog validation lives at
  foundation `mcp/catalog.ts`).
- **Root helpers** — `dispatcher-workspace.ts` (the dispatcher-cwd policy
  shared by startup, the dispatcher service, `dreamux doctor`, and
  `worktree/`), `name-allocator.ts`, and `submission-sources.ts` live at the
  root because no single service owns them. `channel-submission.ts` moved into
  `agent/` (see the `agent/` bullet above) once it needed `submission.ts`, so
  it is no longer a root file. The cross-domain primitives that used to live
  here too — in-flight-work admission counting, deduplication, the keyed
  serial queue, and shutdown-failure aggregation — carried no service-layer
  dependency of their own and moved to `platform/`. There is no shared
  closed-broadcast primitive: `AgentService.closed` / `TeamService.closed` are
  each a plain `readonly closed: Promise<...ClosedFact>`, resolved once in
  place, with no shared publisher/subscriber class behind them.

## Invariants (why it's shaped this way)

- **Drive every runtime through the published AgentRuntime interface.** The
  service resolves a provider from the registry-backed catalog and calls the
  same contract for every runtime; it knows no runtime specifics. The same
  applies to Channels through `ChannelProvider`.
- **The operation is the fence.** A nullable `Promise` field _is_ the state: a
  dissolve, a host stop, or a start publishes its promise before doing the work
  behind it, and a second caller joins that promise instead of starting a
  second operation. Do not add a boolean beside a task, or a phase enum beside
  either. The one named exception is dispatcher terminal close: the separate
  early `WorkFence.isClosing()` is a fact admission and child construction
  read from the same owner, so it must never revert — including
  during the gap between a failed release and a retried one, when the release
  task itself is momentarily `null` so the retry can run. A permanent `closed`
  boolean in the work fence plus a retryable lifecycle `closing` task is what that external reader
  requires; an operation with no such reader (dissolve, host stop, start)
  keeps the one-field shape.
- **A public read crosses the same admission fence as a mutation.** R12
  ruled this for a dispatcher stop: `SchedulerService.list()`,
  `WorkflowService.status()`/`list()`, and every `TeammateOps`/`TeamsPort`
  read (`list`/`status`/`history`/`last`) cross their owner's work fence
  before answering, the same fence their mutating verbs cross —
  there is one fencing rule per child, not a read exception per domain. The
  same composition makes a Team dissolve refuse a status read exactly when
  it refuses the mutation beside it: each child receives the actual Team,
  whose admission checks itself before the dispatcher. Each child owns this
  crossing; an owner never
  re-wraps a child's already-fenced verb. Internal lifecycle calls a close
  or a recovery makes on its own children (`recover`, `start`, `stopAll`,
  `requestStopAll`) stay unfenced — they run the close, not around it.
- **Workflow construction crosses the collection's owner once.** Public
  `async createLocked` enters the collection's existing fence before any
  allocation, workspace, identity, or launch work. Both Workflow scopes hold
  the actual collection; an outer Dispatcher wrapper would recheck in a
  later microtask and could reject work already admitted before close. Keep
  early Team-then-Dispatcher refusal, Promise rejection, and the separate
  late-publication stop and provisional-lock undo. A construction refusal
  does not override Workflow's first reserved terminal intent.
- **A child under construction checks its parent's close, not the other way
  around.** An admitted `spawn`/`send`/`create` crosses its owner's admission
  fence before `close()` can raise it, but only finishes materializing its
  entity afterward — invisible to any sweep the close already ran, and about
  to submit input to a runtime the close is trying to stop. Rather than
  sweeping twice to catch that race, `TeammateCollection`'s and
  `TeamCollection`'s own construction paths read the owner's `isClosing()` as
  soon as the entity exists — synchronously, the moment they register it into
  the live map, for `spawn`/`createFreshEntity` and every `TeamCollection`
  path; after the async build for `send`'s reopen, since composing a launch
  draft (`teammateLaunch`) puts an `await` before the entity exists — and
  self-close it (`stopForHost()`) right there, before it is handed back for
  its first submission, and throws so the caller never submits. A created
  Team is held in the collection's `starting` set, and `TeamService.startCreated`
  checks the dispatcher fence itself before materializing its checkout or
  submitting its initial prompt, abandoning the published record when the
  host is closing: `createNew` stops
  once the record and the leader exist, so the leader's first runtime start
  always happens inside something a host stop reaches. This closes the gap for a brand-new entity's first submission
  only. It is not a substitute for the dispatcher's own two-pass runtime sweep
  (see the `dispatcher-service/index.ts` bullet above): an
  already-materialized entity's pre-fence admission can still start, or
  revive, a runtime after the sweep's first pass already reached that entity,
  because `stopForHost()` fences admission only for its own convergence and
  never moves the entity's phase — catching that is what the sweep's second,
  post-drain pass is for.
- **A closed entity is a record, not a dormant Service.** Terminal facts
  (`team.closed`, `teammate.closed`) evict the exact instance that ended. Read
  models, startup, and physical cleanup answer from records and never
  materialize a closed entity; only `send` may reopen a closed TeamMate, and it
  enters the cache only after that reopen succeeds.
- **One Team, one construction.** Creating a Team publishes its record before
  its object graph is finished, so create and rebuild share one keyed
  construction: a read that arrives mid-create joins it rather than building a
  second owner of the same Team.
- **Dissolve is a submission, and the closed commit is the point of no return
  (R62).** The receipt says accepted and nothing more, before anything has
  stopped. A non-forced worktree precheck (existing force rules) over the
  Team's own checkout and every member checkout is the one refusal this
  operation still offers; once it passes (or `force` skips it),
  dissolve writes the record `closed` — the commit boundary, and the only step
  this operation can still take back (an unfinished Team checkout creation is
  cancelled and awaited first, so the closed patch reads its final state): a
  write that fails clears the fence and
  leaves the Team exactly as it was, so it can be asked again. Once `closed`
  lands the Team is over for good: destroying every child service in turn
  (Workflows' `stopAll()`, the scheduler's own `destroy()`, which deletes its
  own cron store file, the member collection's `closeAll(note)`,
  and the leader's `close()`) and then reclaiming member checkouts with the
  dissolve's `force` and settling the Team checkout are
  best-effort from there: every step is attempted, a failure is only logged,
  and none of it is rolled back, because a `closed` Team is never rebuilt.
  Forced member reclaim starts only after every runtime stop was attempted;
  a member's own ordinary close keeps its non-forced inline cleanup, which
  never discards work. A
  member that dirties a worktree after the precheck no longer refuses the
  dissolve; a non-forced cleanup then only keeps the directory. The Team record's
  `worktree.cleanup_state` plus `worktree_cleanup_force` is the only
  restart-recovery authority; there is no persisted dissolve state machine,
  and a member checkout the process did not reach stays recorded on that
  member's identity under the closed Team.
- **Every managed checkout has one owning record, written first.** The Team
  record owns the Team's checkout; a member's identity owns that member's own
  checkout. A member that omits `repo` borrows the Team directory as a plain
  reuse-cwd workspace, so it can neither clean the Team's checkout nor hold a
  drifting copy of its state: a Team lends its directory, never its checkout.
  The record exists before the checkout and says `deleted` until
  `materialize` persists `preparing` right before `git worktree add` and
  `managed-active` after setup, so there is no unclaimed checkout to discard
  and no claim, lock, or occupancy query. A failed or stopped creation
  reclaims through Git and leaves the record `deleted` (closed for a failed
  creation); a crash in between leaves `preparing`, which the next ordinary
  access (member send/reopen, live member close, Team turn, dissolve,
  closed-Team recovery) reclaims; closing an already-closed member does not.
  Team records and member identities treat these states
  identically.
- **A settled turn is reported unless its owner ended it.** Completion
  delivery folds on the provider's own completion token when there is one,
  delivers an independently failed or stopped turn without inventing one, and
  keeps per-recipient FIFO order. Whether to report at all is the recipient
  scope's fence, read when delivery would start: an entity's own close or host
  release, a Workflow's stop, a dissolving Team, and a dispatcher whose
  admission is closed produce no push. A delivery already started is never
  retracted.
- **Nested dispatch is prevented by MCP injection, not a runtime check.** Role
  differentiation is the tool set and system prompt injected at launch;
  `dispatcher-service/agent.ts` assembles dispatcher tools, and
  `team/leader.ts` assembles leader tools and launch options from that Team's
  own children; `team/service.ts` owns roster observation and lifecycle.
- **Commands are domain-owned.** Each owning module declares its canonical
  Command definitions in its own `commands.ts`, and one registry serves both
  `admin.sock` and the in-process Channel `invoke`. Agent MCP is not a Command
  adapter: tools converge through the generic MCP infrastructure Commands and a
  runtime-bound delegate that calls domain objects directly.
- **Payload readers belong to the layer that owns the fact.** `command/` keeps
  only generic JSON and scalar readers; what a repository request, a history
  query, or a Team status means is read by its own module.
- **cwd is supplied by the launcher.** The dispatcher agent's cwd is its
  validated workspace; a TeamMate's is its resolved target. Managed worktrees
  live under that workspace at
  `<cwd>/.workspace/worktree/<repo-slug>/<slug>/`, never under `~/.dreamux`.
  When a `spawn`/`create` omits `repo`, the work directory is dispatcher-local
  policy: isolated `<cwd>/.workspace/work/<name>/` when
  `dispatchers[].workspace.enabled` is true, or `<cwd>` itself when it is
  false. Both are plain directories, so the dispatcher cwd need not be a git
  repo, and the result is persisted as a `reuse-cwd` worktree.
- **State is a symmetric directory per agent entity.** Every agent is a
  directory holding `identity.json`: durable identity/lifecycle/worktree facts,
  optional append-only `identity_prompt`, persisted admin skill sources, and one
  nullable `session_id` string. The session id is the provider's own prior
  session, persisted verbatim and returned only to the same provider — opaque to
  Core, which stores it, compares it for presence, and hands it back, never
  parsing, indexing, or branching on it. It contains no per-Turn archive and no
  conversation projection. Placement is by owner: `teammate/<name>/` for
  dispatcher-owned TeamMates, `team/<team>/` for that Team's leader (beside
  `record.json`), and `team/<team>/teammate/<name>/` for members. Roles are
  derived from the owning Service, Collection, and directory — never persisted on
  the identity.
- **Visibility is physical directory scoping plus one roster predicate.** A
  dispatcher-scope read lists only `teammate/<name>/`; a team-scope read lists
  only that Team's members, and the leader — which lives at the Team root — is
  reached through `TeamService`, never as a member row. The single
  read-by-name chokepoint applies the same scope check, so a wrong-scope name
  resolves as "does not exist".
- **Names stay dispatcher-global.** The identity store checks persisted entity
  directory names before allocating any concrete name; a directory name stays
  occupied even when its identity is unreadable, and identity creation is
  no-clobber. The reserved-name guard blocks names that would recreate a
  removed layout leaf.
- **Old state is never migrated, and a pre-#233 leftover is no longer actively
  detected either (R47).** 0.x still has no schema migration. `AgentIdentityStore`,
  `CronJobStore`, and `WorkflowRunStore` each hold their persisted document on
  a `TransactionalStore` (`@excitedjs/dreamux-utils`). `CronJobStore` and
  `WorkflowRunStore` each still raise `LegacyStateError` (`platform/errors.ts`)
  from their own inlined version check on a document whose `version` they do
  not recognize, and the identity reader still raises it on an identity file
  still keyed by the pre-#148 `provider_ref` format — both because accepting
  either would run the wrong thing, and every caller propagates the error
  rather than degrading to
  `null`/empty. What no longer happens: `dreamux serve` no longer
  runs a startup pre-flight that aggregates every dispatcher's cron store and
  removed-layout findings and aborts the whole process before the admin socket
  opens. Each store is now read only where its owning Service already reads
  it — a dispatcher's scheduler start, `dreamux doctor`'s cron rows — so a bad
  cron store now fails only that one dispatcher's start (logged, not fatal to
  the process) instead of blocking every dispatcher and the admin socket.
  `dreamux serve` no longer probes for a pre-#233 flat-layout leaf
  (`teammate/records/`, `team/ledger/`, a dispatcher-root
  `channel-bindings.json`, …) or for a record carrying a field this version no
  longer reads, and `dreamux doctor` no longer reports either. A leftover of
  either kind is now inert residue: nothing creates, reads, validates, or
  deletes it. The operator may delete it by hand at their own pace; the
  reserved-name guard exists precisely because that leftover can still be on
  disk beside a live entity directory.

### Team record lifetime

`TeamStore.acquire()` registers before IO and returns an initialized, bound
handle. Construction transfers its hold to the tracked service; the detached
dissolve and startup cleanup each hold until settlement. Release drains the
captured record queue before dropping its holder. A pure read of an already
retained entry joins initialization and returns the committed snapshot without
waiting for queued writes or acquiring a write-lifetime hold. Nonclosed
records, and closed records whose worktree reads `cleanup-pending` or
`preparing`, stay authoritative; ownerless completed history is discarded from
memory and the next access reads disk. `closed` still signals child destruction
attempted before physical Git cleanup, so service eviction alone cannot retire
the record owner. Generic TransactionalStore has no Team lifetime policy.

import type {
  AsyncSeriesHook,
  AsyncSeriesWaterfallHook,
  SyncHook,
  TypedHookMap,
} from 'tapable';

import type {
  AgentRuntimeProvider,
  AgentRuntimeSkillSource,
  AgentRuntimeStatus,
} from './agent-runtime.js';
import type { ChannelProvider } from './channel.js';
import type { JsonValue } from './json.js';
import type { DreamuxLogger } from './logger.js';
import type { McpToolDescriptor, McpToolResult } from './mcp.js';
import type {
  TeamCreateParams,
  TeamCreateRepoRequest,
  TeamWorktreeCleanupState,
} from './team.js';
import type { TeammateStatus } from './teammate.js';

/**
 * A Dreamux plugin: the object a plugin package's zero-argument factory
 * (its `default` export, or the `npm:<pkg>#<export>` export) returns
 * synchronously. Factories and `config.read` must not return thenables.
 *
 * `contribute` and `server` only register and tap. They must not do IO, start
 * timers, or hold resources: `dreamux doctor` runs both while a daemon may be
 * live, and no Dispatcher or channel exists yet to own a resource. Resources
 * belong to object lifecycles (a channel's initialize/start/close, or a hook
 * callback). Both must be synchronous — declared `void`, and enforced at load
 * time by rejecting a returned thenable — since nothing awaits them: an
 * `async` implementation would silently lose any tap it registers after its
 * first `await`.
 */
export interface DreamuxPlugin {
  /** Unique ignoring ASCII case across loaded plugins; spelling is preserved. */
  readonly name: string;
  /**
   * Published to other plugins after every plugin's `server` ran, through
   * `ServerHost.hooks.plugin.for(name)`. Declare its type by augmenting
   * {@link DreamuxPluginApis}.
   */
  readonly api?: unknown;
  /** Synchronously validate this plugin's `plugins[]` config block; a throw fails loading. */
  readonly config?: { read(raw: unknown): unknown };
  contribute?(host: ContributeHost): void;
  server?(host: ServerHost): void;
}

export interface ContributeHost {
  readonly logger: DreamuxLogger;
  /** Registers a channel provider addressed in config as `builtin:<name>`. */
  readonly channelProviders: {
    contribute<TConfig>(name: string, provider: ChannelProvider<TConfig>): void;
  };
  /** Registers an Agent Runtime provider addressed in config as `builtin:<name>`. */
  readonly agentRuntimeProviders: {
    contribute<TConfig>(
      name: string,
      provider: AgentRuntimeProvider<TConfig>,
    ): void;
  };
}

/**
 * Plugin name -> the type of that plugin's `api`. A plugin package that
 * publishes an api augments this interface:
 *
 * ```ts
 * declare module '@excitedjs/dreamux-types' {
 *   interface DreamuxPluginApis { example: ExampleApi }
 * }
 * ```
 */
export interface DreamuxPluginApis {}

export interface ServerHost {
  /** The value this plugin's `config.read` returned; `undefined` without one. */
  readonly config: unknown;
  /** Bound with `plugin: <name>`. */
  readonly logger: DreamuxLogger;
  /**
   * This plugin's own durable state directory, scoped by the plugin's name
   * and no other identity. Core neither creates it nor reads inside it — the
   * plugin owns its own `mkdir`/read/write, the same way every other Dreamux
   * store creates its directory lazily on first write.
   */
  readonly stateDir: string;
  /**
   * Core runs these hooks, and every hook below them, with tapable's own
   * `call` / `promise`, so interceptors added with `hook.intercept` run. Core
   * installs a `register` interceptor first, which wraps each tap: a failing
   * tap is logged with its owning plugin and the other taps still run. Core
   * also wraps `hook.intercept` itself, so every method of a plugin's own
   * interceptor (`call`/`tap`/`loop`/`result`/`done`/`error`/`register`) is
   * guarded the same way — including `done`/`error`, which tapable invokes
   * from a continuation no caller-side try/catch can see, so an unguarded
   * throw there would otherwise hang the hook's own `promise()` forever
   * instead of failing it. A guarded interceptor's throw is attributed to the
   * plugin that added it and follows the same rule as the hook it is on:
   * logged and skipped at runtime, a failed load naming that plugin at load
   * time (`hooks.plugin.for(name)`). Interceptor methods must be synchronous:
   * tapable ignores their return value (except `register`'s), so an `async`
   * method's rejection is logged at runtime and fails loading at load time,
   * and an `async` `register` leaves the tap unchanged even when its promise
   * resolves to a modified tap.
   *
   * Tap names are free-form. The owning plugin of a tap is the plugin whose
   * `server` registered it, or the plugin whose tap callback was running when
   * it registered (including after an `await` inside that callback). Failure
   * logs and doctor name taps by that owner.
   */
  readonly hooks: Readonly<{
    /**
     * Called once per Dispatcher object, right after core constructs it. A tap
     * that throws is only stopped: taps it already added to the Dispatcher's
     * hooks stay.
     */
    dispatcher: SyncHook<[Dispatcher]>;
    /**
     * `for(name)` is called once with that plugin's `api`, after every
     * plugin's `server` ran. Never called for a plugin that is not loaded.
     */
    plugin: TypedHookMap<{
      [K in keyof DreamuxPluginApis]: SyncHook<[DreamuxPluginApis[K]]>;
    }>;
  }>;
}

/** The public face of a Dispatcher, as plugin hooks receive it. */
export interface Dispatcher {
  readonly id: string;
  /** The configured Dispatcher cwd, absolute. */
  readonly cwd: string;
  /**
   * A failing tap does not stop the others. Each `launch` or `teammateLaunch`
   * tap receives its own empty draft, merged into the launch only when the
   * tap succeeds. A `team` or `stop` tap that throws is only stopped: taps it
   * already added to the Team's hooks stay.
   */
  readonly hooks: Readonly<{
    /** Runs each time this Dispatcher's Agent is constructed (each Dispatcher start). */
    launch: AsyncSeriesHook<[LaunchDraft]>;
    /**
     * Runs each time any ordinary TeamMate's Agent is constructed —
     * Dispatcher-spawned, a Team member, or a Workflow agent — never for the
     * Dispatcher's own Agent or a Team's leader (see `launch` / `leaderLaunch`).
     * `teamId` is `null` for a dispatcher-owned TeamMate, the owning Team's id
     * otherwise; `name` is the allocated concrete member name.
     */
    teammateLaunch: AsyncSeriesHook<
      [TeammateLaunchDraft, Readonly<{ teamId: string | null; name: string }>]
    >;
    /**
     * Runs once per `team.create` request that is not a replay of an already
     * accepted one, before the Team is constructed. Each tap receives the
     * previous tap's returned value (the caller's own params for the first
     * tap) and returns the value the next tap sees; the final value is what
     * the Team is built from. `request_id` is not part of this value — replay
     * identity is decided before this hook ever runs.
     */
    createTeam: AsyncSeriesWaterfallHook<[TeamCreateParams]>;
    /**
     * Runs once a Team has a committed durable record: on creation (after the
     * Team record is published, never for discarded name-taken candidates or
     * pre-record failures) and on rebuild (after durable recovery finishes).
     * Every Team handed here either stays live until dissolve / host stop or
     * resolves {@link Team.closed} if post-handoff construction/start fails.
     */
    team: SyncHook<[Team, { readonly origin: 'create' | 'rebuild' }]>;
    /**
     * Fires synchronously once when this Dispatcher begins closing (right when
     * its admission fence closes). Plugins should stop timers and background
     * tasks here without doing blocking work.
     */
    stop: SyncHook<[]>;
  }>;
}

/** One Team member as exposed to plugins through {@link TeamPluginMembersPort}. */
export interface TeamPluginMemberSummary {
  readonly name: string;
  readonly status: TeammateStatus;
  readonly runtimeStatus: AgentRuntimeStatus | null;
  /**
   * Authoritative Core activity fact: `true` when this member currently has an
   * unsettled Core-admitted turn or a runtime start in flight. Does not
   * observe out-of-band native background sub-tasks outside Core turns.
   */
  readonly busy: boolean;
  readonly agentRuntime: string;
  readonly intent: string | null;
  readonly workspacePath: string;
  readonly branch: string | null;
}

/** One configured agent runtime available to spawn inside a Team. */
export interface TeamPluginRuntimeInfo {
  readonly id: string;
  readonly description?: string;
  readonly tags?: readonly string[];
}

/** Outcome of submitting a turn through a plugin Team port. */
export interface TeamPluginSubmissionResult {
  readonly status:
    'submitted' | 'duplicate' | 'stopped' | 'failed' | 'ambiguous';
  readonly error?: string;
}

/** Authoritative worktree outcome returned by {@link TeamPluginMembersPort.close}. */
export interface TeamPluginMemberCloseResult {
  readonly worktree: {
    readonly path: string;
    readonly branch: string | null;
    readonly cleanupState: TeamWorktreeCleanupState;
  };
}

/** Result of spawning a Team member through {@link TeamPluginMembersPort.spawn}. */
export interface TeamPluginMemberSpawnResult extends TeamPluginSubmissionResult {
  readonly member: TeamPluginMemberSummary;
}

/** Input to spawn a Team member through {@link TeamPluginMembersPort.spawn}. */
export interface TeamPluginMemberSpawnInput {
  readonly namePrefix: string;
  readonly intent: string;
  readonly prompt: string;
  readonly agentRuntime?: string;
  readonly identity?: string;
  readonly repo?: TeamCreateRepoRequest;
  readonly reminder?: string;
  /**
   * Invoked after Core allocates the concrete member name and persists the
   * identity record, and before `teammateLaunch` runs for that member's
   * initial construction. Lets a plugin bind its own alias/state to the
   * concrete name before the first launch hook observes it.
   */
  readonly onCreated?: (name: string) => void | Promise<void>;
}

/** One message delivered to a Team member or TeamLeader through a plugin Team port. */
export interface TeamPluginMessageInput {
  readonly text: string;
  /**
   * Optional XML envelope attributes rendered onto the submission root tag.
   * Each key must match Core's safe tag name pattern
   * (`^[A-Za-z_][A-Za-z0-9_.-]*$`); invalid keys throw.
   */
  readonly attrs?: Readonly<Record<string, string>>;
  readonly sourceId?: string;
}

/** One message delivered through the Team member port. */
export interface TeamPluginMemberMessageInput extends TeamPluginMessageInput {
  /**
   * When `true`, only delivers to a non-closed member
   * (returns `{ status: 'stopped' }` instead of waking a closed record).
   */
  readonly activeOnly?: boolean;
}

/** Controlled member-orchestration port exposed to plugins on {@link Team}. */
export interface TeamPluginMembersPort {
  list(): Promise<readonly TeamPluginMemberSummary[]>;
  runtimes(): Promise<readonly TeamPluginRuntimeInfo[]>;
  spawn(
    input: TeamPluginMemberSpawnInput,
  ): Promise<TeamPluginMemberSpawnResult>;
  send(
    name: string,
    input: TeamPluginMemberMessageInput,
  ): Promise<TeamPluginSubmissionResult>;
  close(name: string, note: string): Promise<TeamPluginMemberCloseResult>;
}

export type TeamLeaderInputOrigin =
  'channel' | 'dispatcher' | 'member' | 'cron' | 'plugin';

/**
 * Inbound turn context handed to `team.hooks.leaderInput` after duplicate
 * admission checks and before the turn is submitted to the TeamLeader runtime.
 */
export interface TeamLeaderInputContext {
  /** The Core entry point that submitted this input. */
  readonly origin: TeamLeaderInputOrigin;
  readonly text: string;
  /**
   * Set to `true` to recompute `team.hooks.leaderLaunch` and recycle any live
   * leader runtime (stopping any active runtime generation directly before
   * launching the replacement and preserving the runtime's durable
   * `session_id`) before submitting this turn. Must remain a boolean; setting a
   * non-boolean drops the tap.
   */
  refreshLaunch: boolean;
}

/** The public face of a Team, as plugin hooks receive it. */
export interface Team {
  readonly id: string;
  readonly name: string;
  /** The Team's runtime cwd. */
  readonly workspace: string;
  /**
   * Resolves once after this Team is durably closed and child teardown has run,
   * or when post-handoff creation/rebuild fails before the Team becomes live.
   */
  readonly closed: Promise<unknown>;
  /** Controlled member-management port, fenced by this Team and its Dispatcher. */
  readonly members: TeamPluginMembersPort;
  /**
   * Authoritative Core activity fact for this Team's leader: `true` when the
   * leader currently has an unsettled Core-admitted turn, a runtime start or
   * launch refresh in flight, or Team worktree materialization in flight.
   */
  leaderBusy(): boolean;
  /**
   * Submit a peer-originated message to this Team's leader through the Team
   * and Dispatcher work fences.
   */
  submitLeader(
    input: TeamPluginMessageInput,
  ): Promise<TeamPluginSubmissionResult>;
  /**
   * A failing tap does not stop the others. Each `leaderLaunch` tap
   * receives its own empty draft, merged into the launch only when the tap
   * succeeds. Each `leaderInput` tap's failure is isolated so other taps still
   * run.
   */
  readonly hooks: Readonly<{
    /**
     * Runs each time this Team's TeamLeader Agent is constructed (or refreshed
     * via `leaderInput`'s `refreshLaunch`).
     */
    leaderLaunch: AsyncSeriesHook<[TeamLeaderLaunchDraft]>;
    /**
     * Runs on every non-duplicate submitted TeamLeader input (Channel,
     * Dispatcher/admin, member, cron, plugin), excluding automatic member or
     * workflow completion pushbacks. Plugins can observe inbound text and
     * origin or request a session-preserving runtime launch refresh
     * (`refreshLaunch = true`).
     */
    leaderInput: AsyncSeriesHook<[TeamLeaderInputContext]>;
  }>;
}

/** One tool contributed by a plugin MCP server. */
export interface PluginMcpTool {
  readonly descriptor: McpToolDescriptor;
  execute(args: Readonly<Record<string, JsonValue>>): Promise<McpToolResult>;
}

/** One MCP server contributed by a plugin through a launch hook. */
export interface PluginMcpServer {
  /** Logical MCP server name; must be non-empty and unique per runtime launch. */
  readonly name: string;
  readonly tools: readonly PluginMcpTool[];
}

/**
 * What a launch hook may add. It starts empty: built-in prompts, skill roots,
 * and MCP servers are not in it and cannot be changed. Core appends
 * `instructions` after the built-in prompt, `skillSources` after the built-in
 * roots (fenced against them), and `mcpServers` after the built-in MCP servers
 * (validated per tap and checked for name collisions).
 *
 * This is also the only shape a launch hook itself ever carries: a tap gets
 * its own private one, merged in only after it resolves and passes validation,
 * and a plugin's own `hook.intercept` callback on the hook sees a disconnected
 * one — the accumulator that applies the fences is never handed to a hook, so
 * an interceptor cannot bypass them.
 */
export interface LaunchDraft {
  readonly instructions: string[];
  readonly skillSources: AgentRuntimeSkillSource[];
  readonly mcpServers: PluginMcpServer[];
  /**
   * Optional callback invoked by Core once after this tap's draft passes
   * validation and Core commits the composed launch options to the built Agent
   * or refreshed runtime generation. Not called if the tap throws, its own
   * skill sources or MCP servers fail validation, or the launch/refresh fails
   * before committing. (If a Core- or identity-owned required skill root is
   * unreadable, plugin skill roots are skipped while the tap is still accepted
   * — even if it contributed only `skillSources` — and invokes `onAccepted`.)
   */
  onAccepted?: () => void;
}

/** Launch draft for `team.hooks.leaderLaunch`. */
export interface TeamLeaderLaunchDraft extends LaunchDraft {
  /** Concrete allocated name of this Team's leader agent. */
  readonly leaderName: string;
}

/** Launch draft for `dispatcher.hooks.teammateLaunch`. */
export interface TeammateLaunchDraft extends LaunchDraft {
  /**
   * When set to `true`, Core omits the built-in member `teammate` MCP server,
   * the default owner-messaging prompt sentence, and both native and requested
   * turn-completion pushback to the owner for this member.
   */
  suppressDefaultMemberChannel: boolean;
}

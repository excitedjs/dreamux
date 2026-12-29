/**
 * Failure isolation and owner attribution for every hook core hands to
 * plugins.
 *
 * Core creates each such hook through one of the `*Taps` functions below,
 * which install a tapable `register` interceptor before any plugin sees the
 * hook, then guard `hook.intercept` itself (see {@link guardPluginInterceptors}):
 * every method of an interceptor a plugin adds afterward — `call`, `tap`,
 * `loop`, `result`, `done`, `error`, `register` — runs under the same
 * owner-attributed catch as a tap. tapable invokes `done`/`error`/`loop`/
 * `result` from an internal continuation a caller's own try/catch around
 * `hook.call` / `hook.promise` structurally cannot see, so without this a
 * throwing plugin interceptor would hang an awaited `hook.promise()` forever
 * or crash the process as an unhandled rejection. Core then runs every hook
 * with plain `hook.call` / `hook.promise` and no call-site catch of its own.
 *
 * The owner of a tap or an interceptor is the plugin in whose context it
 * registered: the plugin whose `server` is running, or the plugin whose
 * wrapped tap is executing. It travels in an `AsyncLocalStorage`, so a tap
 * registered inside another tap, including after an `await`, gets the right
 * owner. A tap registered outside any plugin context (for example from a
 * channel extension's event handler) has no owner and is reported by its tap
 * name.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import type {
  AgentRuntimeSkillSource,
  DreamuxLogger,
  LaunchDraft,
  McpToolDescriptor,
  PluginMcpServer,
  TeamLeaderInputContext,
  TeamLeaderLaunchDraft,
  TeammateLaunchDraft,
} from '@excitedjs/dreamux-types';
import type {
  AsyncSeriesHook,
  AsyncSeriesWaterfallHook,
  SyncHook,
} from 'tapable';

import {
  canonicalizeRequiredSkillSources,
  normalizeAgentRuntimeSkillSources,
  type CanonicalSkillRoot,
} from '../agent-runtime/skill-sources.js';
import { validateMcpToolCatalog } from '../mcp/catalog.js';
import {
  canonicalJsonValue,
  JsonValueError,
  JSON_VALUE_UNBOUNDED,
} from '../platform/json-value.js';
import { errorInfo, errorMessage } from '@excitedjs/dreamux-utils';
import { isThenable, PluginLoadError } from './loader.js';

type TapFn = (...args: unknown[]) => unknown;

interface RegisteredTap {
  readonly name: string;
  readonly type: 'sync' | 'async' | 'promise';
  readonly fn: TapFn;
}

/**
 * The part of a tapable hook this module touches. `R` is the hook's own
 * result type: `void` for every hook shape here except {@link waterfallTaps}'s
 * `AsyncSeriesWaterfallHook`, whose `intercept({result})` callback genuinely
 * carries the waterfall's threaded value rather than `void`.
 */
type InterceptableHook<R = void> = Pick<
  SyncHook<unknown[], R>,
  'name' | 'intercept'
>;

const owners = new AsyncLocalStorage<string>();
const ownersByHook = new WeakMap<object, (string | null)[]>();

/** Run `fn` (a plugin's `server`) with `plugin` as the owner of every tap it adds. */
export function runAsPlugin<T>(plugin: string, fn: () => T): T {
  return owners.run(plugin, fn);
}

/** The owner of each tap registered on `hook`, in registration order, for doctor. */
export function tapOwners(hook: object): readonly (string | null)[] {
  return ownersByHook.get(hook) ?? [];
}

function asOwner<T>(owner: string | null, fn: () => T): T {
  return owner === null ? fn() : owners.run(owner, fn);
}

/**
 * Run one tap of any type to completion as a promise, resolving to whatever
 * value the tap produced: a `sync`/`promise` tap's return value, or a
 * callback-style `async` tap's own `result` argument (tapable's node-callback
 * convention, `(err, result) => …`). `isolatedTaps`/`launchDraftTaps` never
 * read this resolved value — those hooks carry no per-tap return value — so
 * forwarding it here only matters to a waterfall-shaped caller
 * ({@link waterfallTaps}), which does.
 */
function invoke(
  tap: RegisteredTap,
  args: readonly unknown[],
): Promise<unknown> {
  if (tap.type !== 'async')
    return Promise.resolve().then(() => tap.fn(...args));
  return new Promise<unknown>((resolve, reject) => {
    tap.fn(...args, (err?: unknown, result?: unknown) => {
      if (err !== undefined && err !== null && err !== false) reject(err);
      else resolve(result);
    });
  });
}

/** The interceptor methods {@link guardPluginInterceptors} wraps. */
const INTERCEPTOR_METHODS = [
  'call',
  'tap',
  'loop',
  'result',
  'done',
  'error',
  'register',
] as const;
type InterceptorMethod = (typeof INTERCEPTOR_METHODS)[number];
type InterceptorFailure = (
  owner: string | null,
  method: InterceptorMethod,
  err: unknown,
) => void;
/** What a plugin interceptor method that returned a promise becomes. */
type AsyncInterceptorResult = (
  owner: string | null,
  method: InterceptorMethod,
  result: Promise<unknown>,
) => void;

/**
 * Wrap `hook.intercept` so every interceptor a plugin registers afterward has
 * each of its own methods (`call`/`tap`/`loop`/`result`/`done`/`error`/`register`)
 * run under the same owner-attributed guard as a tap.
 *
 * tapable invokes `done`/`error`/`loop`/`result` from an internal continuation
 * that is never chained back to the promise `hook.promise()` returns: a throw
 * there does not reach a try/catch around that call — it leaves the promise
 * pending forever and becomes an unhandled rejection instead. Guarding at the
 * point tapable invokes each method, rather than around the call site, closes
 * that gap for every hook shape (`call`, `callAsync`, `promise`) at once, so
 * no caller of a hook built through {@link install} needs its own catch for a
 * plugin's own interceptor.
 *
 * tapable also discards every method's return value except `register`'s, so
 * an `async` interceptor method's promise is never observed. `onAsync`
 * decides what such a promise becomes.
 *
 * `onFailure` decides what a caught throw becomes; each `*Taps` function below
 * passes the same policy it already applies to a failing tap, so an
 * interceptor and a tap on the same hook fail the same way. Must run after
 * core's own `register` interceptor is installed through the hook's own
 * `intercept` (see {@link install}), so that interceptor is never itself
 * guarded.
 */
function guardPluginInterceptors<R = void>(
  hook: InterceptableHook<R>,
  onFailure: InterceptorFailure,
  onAsync: AsyncInterceptorResult,
): void {
  const rawIntercept = hook.intercept.bind(hook);
  hook.intercept = ((
    interceptor: Partial<Record<InterceptorMethod, TapFn>>,
  ) => {
    const owner = owners.getStore() ?? null;
    const guarded: Partial<Record<InterceptorMethod, TapFn>> = {
      ...interceptor,
    };
    for (const method of INTERCEPTOR_METHODS) {
      const fn = interceptor[method];
      if (fn === undefined) continue;
      // A failed `register` must still hand back a valid tap: tapable's
      // retroactive re-registration (an `intercept()` call applying a new
      // interceptor to already-registered taps) assigns this return value
      // straight into its tap list with no check for `undefined`.
      guarded[method] = (...args: unknown[]) => {
        const fallback = (): unknown =>
          method === 'register' ? args[0] : undefined;
        let result: unknown;
        try {
          result = asOwner(owner, () => fn.apply(interceptor, args));
        } catch (err) {
          onFailure(owner, method, err);
          return fallback();
        }
        // tapable discards every interceptor method's return value except
        // `register`'s, so an `async` method's promise is never observed: its
        // rejection would be unhandled and end the process.
        if (isThenable(result)) {
          onAsync(owner, method, Promise.resolve(result));
          return fallback();
        }
        // Tapable's retroactive registration does not apply the normal
        // undefined-means-unchanged rule itself.
        return method === 'register' && result === undefined ? args[0] : result;
      };
    }
    return rawIntercept(guarded as never);
  }) as InterceptableHook<R>['intercept'];
}

function install<R = void>(
  hook: InterceptableHook<R>,
  wrap: (tap: RegisteredTap, owner: string | null) => RegisteredTap,
  onInterceptorFailure: InterceptorFailure,
  onAsyncInterceptor: AsyncInterceptorResult,
): void {
  const registered: (string | null)[] = [];
  ownersByHook.set(hook, registered);
  hook.intercept({
    register: (tap) => {
      const owner = owners.getStore() ?? null;
      registered.push(owner);
      return wrap(
        tap as unknown as RegisteredTap,
        owner,
      ) as unknown as typeof tap;
    },
  });
  guardPluginInterceptors(hook, onInterceptorFailure, onAsyncInterceptor);
}

function reportSkipped(
  log: DreamuxLogger,
  hook: Pick<InterceptableHook, 'name'>,
  name: string,
  owner: string | null,
  err: unknown,
): void {
  log.error(
    { plugin: owner, tap: name, hook: hook.name, err: errorInfo(err) },
    'plugin hook callback failed; its changes were skipped',
  );
}

/**
 * Runtime hooks (`dispatcher`, `team`): a throwing or rejecting tap is logged
 * with its owner and the remaining taps still run. Promise-returning sync taps
 * have their rejection observed without turning the hook asynchronous.
 */
export function isolatedTaps<H extends SyncHook<unknown[]>>(
  hook: H,
  log: DreamuxLogger,
): H {
  install(
    hook,
    (tap, owner) => {
      return {
        ...tap,
        fn: (...args) => {
          let result: unknown;
          try {
            result = asOwner(owner, () => tap.fn(...args));
          } catch (err) {
            reportSkipped(log, hook, tap.name, owner, err);
            return;
          }
          // `dispatcher` and `team` are SyncHooks: a plugin can only `.tap`,
          // but nothing stops that tap's function from being `async`. Its
          // returned promise is not part of the hook's own return value, so
          // an unwatched rejection would otherwise crash the process.
          if (isThenable(result)) {
            Promise.resolve(result).catch((err: unknown) =>
              reportSkipped(log, hook, tap.name, owner, err),
            );
          }
        },
      };
    },
    (owner, method, err) =>
      reportSkipped(log, hook, `intercept.${method}`, owner, err),
    (owner, method, result) => {
      result.catch((err: unknown) =>
        reportSkipped(log, hook, `intercept.${method}`, owner, err),
      );
    },
  );
  return hook;
}

/**
 * `hooks.plugin.for(apiOwner)`: called while plugins load, so a throw fails
 * loading and is attributed to the tap's owner.
 */
export function loadPhaseTaps<H extends InterceptableHook>(
  hook: H,
  apiOwner: string,
): H {
  install(
    hook,
    (tap, owner) => ({
      ...tap,
      fn: (...args) => {
        let result: unknown;
        try {
          result = asOwner(owner, () => tap.fn(...args));
        } catch (err) {
          throw new PluginLoadError(
            owner ?? tap.name,
            'api',
            `while receiving plugin "${apiOwner}" api: ${errorMessage(err)}`,
            { cause: err },
          );
        }
        // `hooks.plugin.for(name)` is a SyncHook: a plugin can only `.tap`, but
        // nothing stops that tap's function from being `async`. Its returned
        // promise would otherwise go unwatched past this load-phase call, so a
        // later rejection would crash the process with no handler; attach one
        // before throwing the load error that already fails the tap by name.
        if (isThenable(result)) {
          Promise.resolve(result).catch(() => {});
          throw new PluginLoadError(
            owner ?? tap.name,
            'api',
            `while receiving plugin "${apiOwner}" api: tap "${tap.name}" must be synchronous`,
          );
        }
        return result;
      },
    }),
    (owner, method, err) => {
      throw new PluginLoadError(
        owner ?? `intercept.${method}`,
        'api',
        `while receiving plugin "${apiOwner}" api: ${errorMessage(err)}`,
        { cause: err },
      );
    },
    // Loading is synchronous: a promise cannot be waited on here, and failing
    // it later from an unobserved `.catch` would crash instead of failing the
    // load by name. Swallow its outcome and fail the load now.
    (owner, method, result) => {
      result.catch(() => {});
      throw new PluginLoadError(
        owner ?? `intercept.${method}`,
        'api',
        `while receiving plugin "${apiOwner}" api: interceptor "${method}" must be synchronous`,
      );
    },
  );
  return hook;
}

function validatePluginMcpServers(
  servers: readonly PluginMcpServer[],
  reservedNames: ReadonlySet<string>,
  acceptedNames: ReadonlySet<string>,
  label: string,
): PluginMcpServer[] {
  if (!Array.isArray(servers)) {
    throw new Error(`plugin "${label}" mcpServers must be an array`);
  }
  if (servers.length === 0) return [];
  const batchNames = new Set<string>();
  const validatedServers: PluginMcpServer[] = [];
  for (let i = 0; i < servers.length; i += 1) {
    const server = servers[i] as unknown;
    if (
      server === null ||
      typeof server !== 'object' ||
      Array.isArray(server)
    ) {
      throw new Error(
        `plugin "${label}" mcpServers[${i}] must be a server object`,
      );
    }
    const candidate = server as Partial<PluginMcpServer>;
    const name = candidate.name;
    if (typeof name !== 'string' || name.trim() === '') {
      throw new Error(
        `plugin "${label}" mcpServers[${i}].name must be a non-empty string`,
      );
    }
    if (reservedNames.has(name)) {
      throw new Error(
        `plugin "${label}" MCP server '${name}' collides with a built-in MCP server`,
      );
    }
    if (acceptedNames.has(name) || batchNames.has(name)) {
      throw new Error(
        `plugin "${label}" MCP server '${name}' is already registered for this launch`,
      );
    }
    if (!Array.isArray(candidate.tools)) {
      throw new Error(
        `plugin "${label}" MCP server '${name}'.tools must be an array`,
      );
    }
    const descriptors: unknown[] = [];
    const executors: PluginMcpServer['tools'][number]['execute'][] = [];
    for (let j = 0; j < candidate.tools.length; j += 1) {
      const tool = candidate.tools[j] as unknown;
      if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) {
        throw new Error(
          `plugin "${label}" MCP server '${name}'.tools[${j}] must be an object`,
        );
      }
      const typedTool = tool as Partial<PluginMcpServer['tools'][number]>;
      if (typeof typedTool.execute !== 'function') {
        throw new Error(
          `plugin "${label}" MCP server '${name}'.tools[${j}].execute must be a function`,
        );
      }
      try {
        descriptors.push(
          canonicalJsonValue(typedTool.descriptor, JSON_VALUE_UNBOUNDED),
        );
      } catch (err) {
        if (err instanceof JsonValueError) {
          throw new Error(
            `plugin "${label}" MCP server '${name}'.tools[${j}].descriptor is not JSON-representable — ${err.message}`,
          );
        }
        throw err;
      }
      executors.push(typedTool.execute.bind(tool));
    }
    const validatedTools = validateMcpToolCatalog(
      descriptors,
      `plugin "${label}" MCP server '${name}' tool catalog`,
    );
    batchNames.add(name);
    validatedServers.push({
      name,
      tools: validatedTools.map((descriptor, index) => ({
        // `validateMcpToolCatalog` proved every optional field is either absent
        // or a concrete value, matching `McpToolDescriptor` under
        // `exactOptionalPropertyTypes`.
        descriptor: descriptor as McpToolDescriptor,
        execute: executors[index]!,
      })),
    });
  }
  return validatedServers;
}

/**
 * The composition a launch hook builds. Never handed to a hook itself (see
 * {@link composeLaunchDraft}): each wrapped tap writes into its own empty
 * sub-draft, and `accept` merges that sub-draft only after the tap resolved
 * and its skill roots and MCP servers passed validation, so a failing tap
 * contributes nothing and a half-pushed draft never reaches a runtime.
 */
class LaunchComposition implements LaunchDraft {
  readonly instructions: string[] = [];
  readonly skillSources: AgentRuntimeSkillSource[] = [];
  readonly mcpServers: PluginMcpServer[] = [];
  suppressDefaultMemberChannel = false;
  private readonly mcpServerNames = new Set<string>();
  private readonly reservedMcpServerNames: ReadonlySet<string>;
  private requiredRoots:
    Promise<readonly CanonicalSkillRoot[] | null> | undefined;

  constructor(
    private readonly requiredSkillSources: readonly AgentRuntimeSkillSource[],
    readonly createSubDraft: () => LaunchDraft,
    reservedMcpServerNames: readonly string[] = [],
  ) {
    this.reservedMcpServerNames = new Set(reservedMcpServerNames);
  }

  /**
   * Canonicalize every required root (the built-in roots and a TeamLeader
   * identity's persisted roots) once per launch, outside any tap's
   * attribution, and reuse the result for every `accept` call: a required
   * root that turns unreadable between two taps of the same launch must not
   * surface as a later tap's own fence failure. `null` means one is
   * unreadable; `accept` never re-touches the filesystem for required roots.
   */
  private canonicalRequiredRoots(
    log: DreamuxLogger,
  ): Promise<readonly CanonicalSkillRoot[] | null> {
    this.requiredRoots ??= (async () => {
      const canonical: CanonicalSkillRoot[] = [];
      // One source at a time, so an unreadable root's own log names it —
      // canonicalizeRequiredSkillSources itself only reports a RuleViolation
      // message, not which of several sources it came from.
      for (const source of this.requiredSkillSources) {
        try {
          const [root] = await canonicalizeRequiredSkillSources(
            [source],
            'launch skill roots',
          );
          canonical.push(root!);
        } catch (err) {
          log.error(
            {
              skillSource: source.name,
              path: source.path,
              err: errorInfo(err),
            },
            'a required skill root is unreadable; plugin skill roots are skipped for this launch',
          );
          return null;
        }
      }
      return canonical;
    })();
    return this.requiredRoots;
  }

  async requiredRootsReadable(log: DreamuxLogger): Promise<boolean> {
    return (await this.canonicalRequiredRoots(log)) !== null;
  }

  async accept(
    sub: LaunchDraft,
    label: string,
    log: DreamuxLogger,
  ): Promise<void> {
    // Validate ALL fields before mutating any accumulated state so a partial
    // failure never leaks skill roots, instructions, or MCP servers.
    const validatedServers = validatePluginMcpServers(
      sub.mcpServers,
      this.reservedMcpServerNames,
      this.mcpServerNames,
      label,
    );
    if (!Array.isArray(sub.instructions)) {
      throw new Error(`plugin "${label}" instructions must be an array`);
    }
    if (sub.instructions.some((item) => typeof item !== 'string')) {
      throw new Error(
        `plugin "${label}" instructions must contain only strings`,
      );
    }
    if (!Array.isArray(sub.skillSources)) {
      throw new Error(`plugin "${label}" skillSources must be an array`);
    }
    if (
      'suppressDefaultMemberChannel' in sub &&
      typeof (sub as TeammateLaunchDraft).suppressDefaultMemberChannel !==
        'boolean'
    ) {
      throw new Error(
        `plugin "${label}" suppressDefaultMemberChannel must be a boolean`,
      );
    }
    if (sub.onAccepted !== undefined && typeof sub.onAccepted !== 'function') {
      throw new Error(
        `plugin "${label}" onAccepted must be a function when provided`,
      );
    }
    let nextSkillSources: AgentRuntimeSkillSource[] | null = null;
    if (
      sub.skillSources.length > 0 &&
      (await this.requiredRootsReadable(log))
    ) {
      const requiredRoots = (await this.canonicalRequiredRoots(log))!;
      nextSkillSources = await normalizeAgentRuntimeSkillSources(
        [...this.skillSources, ...sub.skillSources],
        {
          label: `plugin "${label}" skillSources`,
          requiredRoots,
        },
      );
    }

    // All validation passed — commit atomically.
    if (nextSkillSources !== null) {
      this.skillSources.splice(
        0,
        this.skillSources.length,
        ...nextSkillSources,
      );
    }
    this.instructions.push(...sub.instructions);
    for (const server of validatedServers) {
      this.mcpServerNames.add(server.name);
      this.mcpServers.push(server);
    }
    if (
      'suppressDefaultMemberChannel' in sub &&
      (sub as TeammateLaunchDraft).suppressDefaultMemberChannel === true
    ) {
      this.suppressDefaultMemberChannel = true;
    }
    if (typeof sub.onAccepted === 'function') {
      try {
        const result: unknown = sub.onAccepted();
        if (isThenable(result)) {
          Promise.resolve(result).catch((err: unknown) => {
            log.warn(
              { plugin: label, err: errorInfo(err) },
              'plugin launch onAccepted callback rejected after merge',
            );
          });
        }
      } catch (err) {
        log.warn(
          { plugin: label, err: errorInfo(err) },
          'plugin launch onAccepted callback threw after merge',
        );
      }
    }
  }
}

/**
 * The real {@link LaunchComposition} behind each opaque handle
 * {@link composeLaunchDraft} passes to the hook. A plugin's own
 * `hook.intercept` callbacks receive that same handle, never the
 * composition: it carries none of the fence or attribution machinery, so an
 * interceptor cannot push a skill root or MCP server past validation the way a
 * tap's sub-draft is checked. Any fields an interceptor writes onto the handle
 * itself are never read back — only a tap's own sub-draft, merged through
 * `accept`, reaches the launch.
 */
const compositionsByHandle = new WeakMap<object, LaunchComposition>();

/**
 * Launch hooks (`launch`, `leaderLaunch`, `teammateLaunch`). `D` is the draft
 * subtype (`LaunchDraft`, `TeamLeaderLaunchDraft`, or `TeammateLaunchDraft`),
 * and `C` is the trailing context tuple a hook carries beside the draft handle.
 */
export function launchDraftTaps<
  D extends LaunchDraft = LaunchDraft,
  C extends unknown[] = [],
>(
  hook: AsyncSeriesHook<[D, ...C]>,
  log: DreamuxLogger,
): AsyncSeriesHook<[D, ...C]> {
  install(
    hook,
    (tap, owner) => ({
      ...tap,
      type: 'promise',
      fn: async (handle, ...context) => {
        // Set by composeLaunchDraft*, the only callers that ever fire this hook.
        const composition = compositionsByHandle.get(handle as object)!;
        const sub = composition.createSubDraft();
        try {
          await asOwner(owner, () => invoke(tap, [sub, ...context]));
          await composition.accept(sub, owner ?? tap.name, log);
        } catch (err) {
          reportSkipped(log, hook, tap.name, owner, err);
        }
      },
    }),
    (owner, method, err) =>
      reportSkipped(log, hook, `intercept.${method}`, owner, err),
    (owner, method, result) => {
      result.catch((err: unknown) =>
        reportSkipped(log, hook, `intercept.${method}`, owner, err),
      );
    },
  );
  return hook;
}

async function runLaunchComposition<D extends LaunchDraft, C extends unknown[]>(
  hook: AsyncSeriesHook<[D, ...C]>,
  requiredSkillSources: readonly AgentRuntimeSkillSource[],
  createSubDraft: () => D,
  reservedMcpServerNames: readonly string[],
  context: C,
): Promise<LaunchComposition> {
  const composition = new LaunchComposition(
    requiredSkillSources,
    createSubDraft,
    reservedMcpServerNames,
  );
  const handle = createSubDraft();
  compositionsByHandle.set(handle, composition);
  const fire = hook.promise.bind(hook) as unknown as (
    draft: D,
    ...rest: C
  ) => Promise<void>;
  await fire(handle, ...context);
  return composition;
}

/**
 * Run a launch hook created by {@link launchDraftTaps}. Plugin skill roots are
 * fenced against `requiredSkillSources`, and plugin MCP servers are validated
 * per tap against `reservedMcpServerNames` and earlier taps.
 */
export async function composeLaunchDraft<C extends unknown[] = []>(
  hook: AsyncSeriesHook<[LaunchDraft, ...C]>,
  requiredSkillSources: readonly AgentRuntimeSkillSource[],
  ...context: C
): Promise<LaunchDraft> {
  return runLaunchComposition(
    hook,
    requiredSkillSources,
    () => ({ instructions: [], skillSources: [], mcpServers: [] }),
    [],
    context,
  );
}

/** Run `dispatcher.hooks.launch` with built-in server name collision checks. */
export async function composeDispatcherLaunchDraft(
  hook: AsyncSeriesHook<[LaunchDraft]>,
  requiredSkillSources: readonly AgentRuntimeSkillSource[],
  reservedMcpServerNames: readonly string[],
): Promise<LaunchDraft> {
  return runLaunchComposition(
    hook,
    requiredSkillSources,
    () => ({ instructions: [], skillSources: [], mcpServers: [] }),
    reservedMcpServerNames,
    [],
  );
}

/** Run `team.hooks.leaderLaunch` carrying the concrete `leaderName`. */
export async function composeTeamLeaderLaunchDraft(
  hook: AsyncSeriesHook<[TeamLeaderLaunchDraft]>,
  requiredSkillSources: readonly AgentRuntimeSkillSource[],
  options: {
    readonly leaderName: string;
    readonly reservedMcpServerNames: readonly string[];
  },
): Promise<LaunchDraft> {
  return runLaunchComposition(
    hook,
    requiredSkillSources,
    () => ({
      leaderName: options.leaderName,
      instructions: [],
      skillSources: [],
      mcpServers: [],
    }),
    options.reservedMcpServerNames,
    [],
  );
}

/** Run `dispatcher.hooks.teammateLaunch` carrying `{ teamId, name }`. */
export async function composeTeammateLaunchDraft(
  hook: AsyncSeriesHook<
    [TeammateLaunchDraft, Readonly<{ teamId: string | null; name: string }>]
  >,
  requiredSkillSources: readonly AgentRuntimeSkillSource[],
  context: Readonly<{ teamId: string | null; name: string }>,
  options: { readonly reservedMcpServerNames: readonly string[] },
): Promise<TeammateLaunchDraft> {
  const frozenContext = Object.freeze({
    teamId: context.teamId,
    name: context.name,
  });
  const composition = await runLaunchComposition(
    hook,
    requiredSkillSources,
    () => ({
      instructions: [],
      skillSources: [],
      mcpServers: [],
      suppressDefaultMemberChannel: false,
    }),
    options.reservedMcpServerNames,
    [frozenContext],
  );
  return {
    instructions: composition.instructions,
    skillSources: composition.skillSources,
    mcpServers: composition.mcpServers,
    suppressDefaultMemberChannel: composition.suppressDefaultMemberChannel,
  };
}

interface LeaderInputAccumulator {
  readonly source: string;
  readonly text: string;
  readonly appendInstructions: string[];
  refreshLaunch: boolean;
}

const leaderInputsByHandle = new WeakMap<object, LeaderInputAccumulator>();

/**
 * Inbound TeamLeader hook (`team.hooks.leaderInput`): each tap receives its
 * own isolated context, and its `appendInstructions` and `refreshLaunch` flag
 * are merged only when the tap resolves without throwing.
 */
export function leaderInputTaps(
  hook: AsyncSeriesHook<[TeamLeaderInputContext]>,
  log: DreamuxLogger,
): AsyncSeriesHook<[TeamLeaderInputContext]> {
  install(
    hook,
    (tap, owner) => ({
      ...tap,
      type: 'promise',
      fn: async (handle) => {
        const acc = leaderInputsByHandle.get(handle as object)!;
        const sub: TeamLeaderInputContext = {
          source: acc.source,
          text: acc.text,
          appendInstructions: [],
          refreshLaunch: false,
        };
        try {
          await asOwner(owner, () => invoke(tap, [sub]));
          if (
            !Array.isArray(sub.appendInstructions) ||
            sub.appendInstructions.some((item) => typeof item !== 'string')
          ) {
            throw new Error(
              'leaderInput appendInstructions must be an array of strings',
            );
          }
          acc.appendInstructions.push(...sub.appendInstructions);
          if (sub.refreshLaunch === true) acc.refreshLaunch = true;
        } catch (err) {
          reportSkipped(log, hook, tap.name, owner, err);
        }
      },
    }),
    (owner, method, err) =>
      reportSkipped(log, hook, `intercept.${method}`, owner, err),
    (owner, method, result) => {
      result.catch((err: unknown) =>
        reportSkipped(log, hook, `intercept.${method}`, owner, err),
      );
    },
  );
  return hook;
}

/** Run `team.hooks.leaderInput` safely against an opaque handle. */
export async function runLeaderInputHook(
  hook: AsyncSeriesHook<[TeamLeaderInputContext]>,
  input: { readonly source: string; readonly text: string },
): Promise<{
  readonly appendInstructions: string[];
  readonly refreshLaunch: boolean;
}> {
  const acc: LeaderInputAccumulator = {
    source: input.source,
    text: input.text,
    appendInstructions: [],
    refreshLaunch: false,
  };
  const handle: TeamLeaderInputContext = {
    source: input.source,
    text: input.text,
    appendInstructions: [],
    refreshLaunch: false,
  };
  leaderInputsByHandle.set(handle, acc);
  await hook.promise(handle);
  return {
    appendInstructions: acc.appendInstructions,
    refreshLaunch: acc.refreshLaunch,
  };
}

/**
 * A runtime waterfall hook (`createTeam`): each tap receives the previous
 * tap's returned value (the caller's own initial value for the first tap) and
 * returns the value the next tap sees — `undefined` means unchanged, tapable's
 * own waterfall semantics, untouched by this wrapper. A throwing or rejecting
 * tap is logged with its owner and the chain keeps the value it already had:
 * the failing tap's own change is dropped, never the whole hook's result —
 * "skip and keep the chain's current value," the same failure isolation
 * {@link isolatedTaps} and {@link launchDraftTaps} give their own hook shapes.
 */
export function waterfallTaps<T>(
  hook: AsyncSeriesWaterfallHook<[T]>,
  log: DreamuxLogger,
): AsyncSeriesWaterfallHook<[T]> {
  // Pin install()'s result type to T explicitly: inference alone cannot
  // recover T from AsyncSeriesWaterfallHook<[T]>'s shape through
  // InterceptableHook<R>'s contravariant `intercept` parameter position.
  install<T>(
    hook,
    (tap, owner) => ({
      ...tap,
      type: 'promise',
      fn: async (value: unknown) => {
        try {
          return await asOwner(owner, () => invoke(tap, [value]));
        } catch (err) {
          reportSkipped(log, hook, tap.name, owner, err);
          return value;
        }
      },
    }),
    (owner, method, err) =>
      reportSkipped(log, hook, `intercept.${method}`, owner, err),
    (owner, method, result) => {
      result.catch((err: unknown) =>
        reportSkipped(log, hook, `intercept.${method}`, owner, err),
      );
    },
  );
  return hook;
}

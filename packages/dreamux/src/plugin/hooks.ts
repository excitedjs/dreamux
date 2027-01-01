/**
 * Failure isolation and owner attribution for every hook core hands to
 * plugins.
 *
 * Core creates each such hook through one of the `*Taps` functions below (or
 * in `./launch-draft.ts`), which install a tapable `register` interceptor
 * before any plugin sees the hook, then guard `hook.intercept` itself (see
 * {@link guardPluginInterceptors}): every method of an interceptor a plugin
 * adds afterward — `call`, `tap`, `loop`, `result`, `done`, `error`,
 * `register` — runs under the same owner-attributed catch as a tap. tapable
 * invokes `done`/`error`/`loop`/`result` from an internal continuation a
 * caller's own try/catch around `hook.call` / `hook.promise` structurally
 * cannot see, so without this a throwing plugin interceptor would hang an
 * awaited `hook.promise()` forever or crash the process as an unhandled
 * rejection. Core then runs every hook with plain `hook.call` / `hook.promise`
 * and no call-site catch of its own.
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
  DreamuxLogger,
  TeamLeaderInputContext,
} from '@excitedjs/dreamux-types';
import { errorInfo, errorMessage } from '@excitedjs/dreamux-utils';
import type {
  AsyncSeriesHook,
  AsyncSeriesWaterfallHook,
  SyncHook,
} from 'tapable';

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

export function asOwner<T>(owner: string | null, fn: () => T): T {
  return owner === null ? fn() : owners.run(owner, fn);
}

/**
 * Run one tap of any type to completion as a promise, resolving to whatever
 * value the tap produced: a `sync`/`promise` tap's return value, or a
 * callback-style `async` tap's own `result` argument (tapable's node-callback
 * convention, `(err, result) => …`).
 */
export function invoke(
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

export function reportSkipped(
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
 * Install a runtime hook's `register` wrapper with the standard log-and-skip
 * policy for both synchronous and async plugin-added interceptors.
 */
export function installRuntimeHook<R = void>(
  hook: InterceptableHook<R>,
  log: DreamuxLogger,
  wrap: (tap: RegisteredTap, owner: string | null) => RegisteredTap,
): void {
  install<R>(
    hook,
    wrap,
    (owner, method, err) =>
      reportSkipped(log, hook, `intercept.${method}`, owner, err),
    (owner, method, result) => {
      result.catch((err: unknown) =>
        reportSkipped(log, hook, `intercept.${method}`, owner, err),
      );
    },
  );
}

/**
 * Runtime sync hooks (`dispatcher`, `team`, `stop`): a throwing or rejecting
 * tap is logged with its owner and the remaining taps still run.
 * Promise-returning sync taps have their rejection observed without turning
 * the hook asynchronous.
 */
export function isolatedTaps<H extends SyncHook<unknown[]>>(
  hook: H,
  log: DreamuxLogger,
): H {
  installRuntimeHook(hook, log, (tap, owner) => ({
    ...tap,
    fn: (...args) => {
      let result: unknown;
      try {
        result = asOwner(owner, () => tap.fn(...args));
      } catch (err) {
        reportSkipped(log, hook, tap.name, owner, err);
        return;
      }
      // `dispatcher`, `team`, and `stop` are SyncHooks: a plugin can only
      // `.tap`, but nothing stops that tap's function from being `async`. Its
      // returned promise is not part of the hook's own return value, so an
      // unwatched rejection would otherwise crash the process.
      if (isThenable(result)) {
        Promise.resolve(result).catch((err: unknown) =>
          reportSkipped(log, hook, tap.name, owner, err),
        );
      }
    },
  }));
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

type LeaderInputFacts = Pick<TeamLeaderInputContext, 'origin' | 'text'>;

interface LeaderInputAccumulator extends LeaderInputFacts {
  refreshLaunch: boolean;
}

const leaderInputsByHandle = new WeakMap<object, LeaderInputAccumulator>();

/**
 * Inbound TeamLeader hook (`team.hooks.leaderInput`): each tap receives its
 * own isolated context, and its `refreshLaunch` flag is merged only when the
 * tap resolves without throwing and keeps `refreshLaunch` boolean.
 */
export function leaderInputTaps(
  hook: AsyncSeriesHook<[TeamLeaderInputContext]>,
  log: DreamuxLogger,
): AsyncSeriesHook<[TeamLeaderInputContext]> {
  installRuntimeHook(hook, log, (tap, owner) => ({
    ...tap,
    type: 'promise',
    fn: async (handle) => {
      const acc = leaderInputsByHandle.get(handle as object)!;
      const sub: TeamLeaderInputContext = {
        origin: acc.origin,
        text: acc.text,
        refreshLaunch: false,
      };
      try {
        await asOwner(owner, () => invoke(tap, [sub]));
        if (typeof sub.refreshLaunch !== 'boolean') {
          throw new Error('leaderInput refreshLaunch must be a boolean');
        }
        if (sub.refreshLaunch) acc.refreshLaunch = true;
      } catch (err) {
        reportSkipped(log, hook, tap.name, owner, err);
      }
    },
  }));
  return hook;
}

/** Run `team.hooks.leaderInput` safely against an opaque handle. */
export async function runLeaderInputHook(
  hook: AsyncSeriesHook<[TeamLeaderInputContext]>,
  input: LeaderInputFacts,
): Promise<{ readonly refreshLaunch: boolean }> {
  const acc: LeaderInputAccumulator = {
    ...input,
    refreshLaunch: false,
  };
  const handle: TeamLeaderInputContext = {
    ...input,
    refreshLaunch: false,
  };
  leaderInputsByHandle.set(handle, acc);
  await hook.promise(handle);
  return { refreshLaunch: acc.refreshLaunch };
}

/**
 * A runtime waterfall hook (`createTeam`): each tap receives the previous
 * tap's returned value (the caller's own initial value for the first tap) and
 * returns the value the next tap sees — `undefined` means unchanged, tapable's
 * own waterfall semantics, untouched by this wrapper. A throwing or rejecting
 * tap is logged with its owner and the chain keeps the value it already had:
 * the failing tap's own change is dropped, never the whole hook's result —
 * "skip and keep the chain's current value," the same failure isolation
 * {@link isolatedTaps} and launch hooks give their own hook shapes.
 */
export function waterfallTaps<T>(
  hook: AsyncSeriesWaterfallHook<[T]>,
  log: DreamuxLogger,
): AsyncSeriesWaterfallHook<[T]> {
  // Pin installRuntimeHook()'s result type to T explicitly: inference alone
  // cannot recover T from AsyncSeriesWaterfallHook<[T]>'s shape through
  // InterceptableHook<R>'s contravariant `intercept` parameter position.
  installRuntimeHook<T>(hook, log, (tap, owner) => ({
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
  }));
  return hook;
}

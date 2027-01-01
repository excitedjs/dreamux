import type {
  AgentRuntime,
  AgentRuntimeInterruptOutcome,
} from '@excitedjs/dreamux-types';

import { InFlightWork } from '../../platform/in-flight-work.js';
import type { RuntimeGeneration } from './runtime-generation.js';
import type { LaunchRefreshHook } from './service-types.js';

type LaunchSwapOutcome =
  | { readonly kind: 'retry' }
  | { readonly kind: 'stopped' }
  | {
      readonly kind: 'acquired';
      readonly leavePreSubmit: () => void;
      readonly startPromise: Promise<AgentRuntime | null> | null;
    };

export type RefreshAcquireResult =
  | {
      readonly leavePreSubmit: () => void;
      readonly startPromise: Promise<AgentRuntime | null> | null;
      readonly interruptedByUser: false;
    }
  | {
      readonly leavePreSubmit: null;
      readonly startPromise: null;
      readonly interruptedByUser: boolean;
    };

/**
 * Coordinates launch-refresh runtime swaps against ordinary submissions:
 * ordinary active turns without a launch refresh NEVER block concurrent inputs
 * (#63). When a launch refresh is requested, the gate claims `swap`, drains
 * in-flight pre-submit handoffs, and directly stops and recycles the live
 * runtime via `recycleForLaunchRefresh()` (just like host stop / daemon
 * restart) rather than waiting for active turns to finish — handing off Gen 2's
 * start before releasing `swap` so concurrent completions and ordinary inputs
 * join Gen 2 rather than poking dying Gen 1.
 *
 * Also owns:
 * - host-stop / entity-close cancellation (`abortForStop` / `resetAfterHostStop`),
 * - user `/stop` cancellation of queued refreshes (`interrupt`), tracked per
 *   aborted signal so concurrent `/stop` calls never overwrite each other and a
 *   throwing `runtime.interrupt()` still lets the caller close its display card,
 * - happens-before coalescing (`prepareCounter` / `lastCompletedPrepareId`) so
 *   back-to-back queued refreshes share a single swap without false coalescing,
 * - synchronous Gen-2 start handoff before releasing `swap` so concurrent
 *   completions (`prepareCompletion` / `submitCompletionInput`) join Gen 2
 *   instead of seeing an empty dead valley.
 */
export class LaunchRefreshGate {
  private swap: Promise<LaunchSwapOutcome> | null = null;
  private readonly preSubmit = new InFlightWork();
  /** Non-canceled refresh waits mapped to their interrupt cancel hook. */
  private readonly pendingTokens = new Map<object, (() => void) | undefined>();
  private prepareCounter = 0;
  private lastCompletedPrepareId = 0;
  /** Aborted synchronously when host stop or close begins so swaps never strand shutdown. */
  private stopAbort = new AbortController();
  private interruptAbort = new AbortController();
  private readonly interruptSettlements = new WeakMap<
    AbortSignal,
    Promise<boolean>
  >();

  constructor(private readonly runtimeGeneration: RuntimeGeneration) {}

  /** Authoritative activity fact covering queued refreshes, swaps, and pre-submit handoff. */
  isBusy(): boolean {
    return (
      this.pendingTokens.size > 0 || this.swap !== null || !this.preSubmit.idle
    );
  }

  /** Abort queued swaps synchronously when close or host stop begins. */
  abortForStop(): void {
    this.pendingTokens.clear();
    this.stopAbort.abort();
  }

  /** Re-arm the stop signal after a reversible host stop completes on an active entity. */
  resetAfterHostStop(): void {
    this.stopAbort = new AbortController();
  }

  /** Wait until any active runtime swap has handed off or aborted. */
  async waitForSwap(): Promise<void> {
    while (this.swap !== null) {
      await this.swap.catch(() => undefined);
    }
  }

  /**
   * Acquire pre-submit ownership for one submission, running a launch refresh
   * swap first when `launchRefresh` is supplied.
   *
   * Without `launchRefresh`, checks `swap === null` and enters `preSubmit` in
   * the same synchronous turn with zero microtask yield in between.
   */
  async acquireForSubmission(input: {
    readonly launchRefresh?: LaunchRefreshHook | undefined;
    readonly isActive: () => boolean;
    readonly beginStart: () => Promise<AgentRuntime | null>;
    readonly onCancelByInterrupt?: (() => void) | undefined;
  }): Promise<RefreshAcquireResult> {
    if (input.launchRefresh === undefined) {
      while (this.swap !== null) {
        await this.swap.catch(() => undefined);
      }
      return {
        leavePreSubmit: this.preSubmit.enter(),
        startPromise: null,
        interruptedByUser: false,
      };
    }
    const launchRefresh = input.launchRefresh;
    return this.runInterruptibleRefresh({
      isActive: input.isActive,
      beginStart: input.beginStart,
      onCancelByInterrupt: input.onCancelByInterrupt,
      performSwap: async (signal, stopSignal) => {
        if (signal.aborted || !input.isActive()) return false;
        const prepared = await launchRefresh.compose();
        if (prepared === null || signal.aborted || !input.isActive()) {
          return false;
        }
        // Teardown begins here: `/stop` before this point aborts cleanly
        // without silencing Gen 1's `eventLease` or firing `commitAccepted()`.
        // Once `recycleForLaunchRefresh()` starts, finish under `stopSignal`
        // so host stop / entity close still aborts teardown cleanly.
        const outcome = await this.runtimeGeneration.recycleForLaunchRefresh(
          prepared.options,
          stopSignal,
        );
        if (outcome !== 'applied') return false;
        prepared.commitAccepted();
        return true;
      },
    });
  }

  async interrupt(
    onCanceledIdleRefresh: () => void,
  ): Promise<AgentRuntimeInterruptOutcome> {
    const canceledRefresh = this.pendingTokens.size > 0;
    // Release pending refresh waiters' queued-work ownership synchronously
    // before awaiting runtime interrupt so an active turn's `turn.ended` is
    // not falsely tagged `continues: true`.
    for (const onCancel of this.pendingTokens.values()) {
      onCancel?.();
    }
    this.pendingTokens.clear();
    const abortedController = this.interruptAbort;
    this.interruptAbort = new AbortController();
    abortedController.abort();
    const run = (async (): Promise<AgentRuntimeInterruptOutcome> => {
      const runtime = await this.runtimeGeneration
        .existingRuntimeAfterStart()
        .catch(() => null);
      const outcome: AgentRuntimeInterruptOutcome =
        runtime === null ? { status: 'idle' } : await runtime.interrupt();
      if (outcome.status === 'idle' && canceledRefresh) {
        onCanceledIdleRefresh();
        return { status: 'interrupted' };
      }
      return outcome;
    })();
    const settled = run.then(
      (outcome) => outcome.status === 'interrupted',
      () => false,
    );
    this.interruptSettlements.set(abortedController.signal, settled);
    return run;
  }

  private async runInterruptibleRefresh(deps: {
    readonly isActive: () => boolean;
    readonly performSwap: (
      signal: AbortSignal,
      stopSignal: AbortSignal,
    ) => Promise<boolean>;
    readonly beginStart: () => Promise<AgentRuntime | null>;
    readonly onCancelByInterrupt?: (() => void) | undefined;
  }): Promise<RefreshAcquireResult> {
    const stopSignal = this.stopAbort.signal;
    const interruptSignal = this.interruptAbort.signal;
    const signal = AbortSignal.any([stopSignal, interruptSignal]);
    const observedPrepareId = this.prepareCounter;
    const token = {};
    this.pendingTokens.set(token, deps.onCancelByInterrupt);
    let acquired: {
      readonly leavePreSubmit: () => void;
      readonly startPromise: Promise<AgentRuntime | null> | null;
    } | null;
    try {
      acquired = await this.runRefresh({
        signal,
        stopSignal,
        observedPrepareId,
        isActive: deps.isActive,
        performSwap: deps.performSwap,
        beginStart: deps.beginStart,
      });
    } finally {
      this.pendingTokens.delete(token);
    }
    if (acquired !== null && !signal.aborted) {
      return {
        leavePreSubmit: acquired.leavePreSubmit,
        startPromise: acquired.startPromise,
        interruptedByUser: false,
      };
    }
    acquired?.leavePreSubmit();
    const canceledByInterrupt =
      interruptSignal.aborted && !stopSignal.aborted && deps.isActive();
    if (canceledByInterrupt) {
      const interruptSucceeded =
        (await this.interruptSettlements.get(interruptSignal)) ?? false;
      return {
        leavePreSubmit: null,
        startPromise: null,
        interruptedByUser: interruptSucceeded,
      };
    }
    return {
      leavePreSubmit: null,
      startPromise: null,
      interruptedByUser: false,
    };
  }

  private async runRefresh(deps: {
    readonly signal: AbortSignal;
    readonly stopSignal: AbortSignal;
    readonly observedPrepareId: number;
    readonly isActive: () => boolean;
    readonly performSwap: (
      signal: AbortSignal,
      stopSignal: AbortSignal,
    ) => Promise<boolean>;
    readonly beginStart: () => Promise<AgentRuntime | null>;
  }): Promise<{
    readonly leavePreSubmit: () => void;
    readonly startPromise: Promise<AgentRuntime | null> | null;
  } | null> {
    const canRefresh = () => !deps.signal.aborted && deps.isActive();
    while (true) {
      if (!canRefresh()) return null;
      if (this.lastCompletedPrepareId > deps.observedPrepareId) {
        while (this.swap !== null) {
          await raceWithAbort(
            this.swap.catch(() => undefined),
            deps.signal,
          );
          if (!canRefresh()) return null;
        }
        return {
          leavePreSubmit: this.preSubmit.enter(),
          startPromise: null,
        };
      }
      if (this.swap !== null) {
        await raceWithAbort(
          this.swap.catch(() => undefined),
          deps.signal,
        );
        continue;
      }
      const task = (async (): Promise<LaunchSwapOutcome> => {
        await raceWithAbort(this.preSubmit.drain(), deps.signal);
        if (!canRefresh()) return { kind: 'stopped' };
        if (this.lastCompletedPrepareId > deps.observedPrepareId) {
          return { kind: 'retry' };
        }
        const myPrepareId = (this.prepareCounter += 1);
        const swapped = await deps.performSwap(deps.signal, deps.stopSignal);
        if (!swapped) return { kind: 'stopped' };
        this.lastCompletedPrepareId = myPrepareId;
        if (!canRefresh()) return { kind: 'stopped' };
        // Start the replacement runtime and reserve pre-submit ownership
        // synchronously BEFORE clearing `swap`, so concurrent completions join
        // the new start and no other refresh can race ahead of this submission.
        const startPromise = deps.beginStart();
        void startPromise.catch(() => undefined);
        return {
          kind: 'acquired',
          leavePreSubmit: this.preSubmit.enter(),
          startPromise,
        };
      })().finally(() => {
        if (this.swap === task) this.swap = null;
      });
      this.swap = task;
      const outcome = await task;
      if (outcome.kind === 'retry') continue;
      if (outcome.kind === 'stopped') return null;
      if (!canRefresh()) {
        outcome.leavePreSubmit();
        return null;
      }
      return {
        leavePreSubmit: outcome.leavePreSubmit,
        startPromise: outcome.startPromise,
      };
    }
  }
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | undefined> {
  if (signal === undefined) return promise;
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

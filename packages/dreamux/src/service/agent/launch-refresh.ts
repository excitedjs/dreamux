import type {
  AgentRuntime,
  AgentRuntimeInterruptOutcome,
} from '@excitedjs/dreamux-types';

import { InFlightWork } from '../../platform/in-flight-work.js';
import type { RuntimeGeneration } from './runtime-generation.js';
import type { LaunchRefreshHook } from './service-types.js';
import { raceWithAbort, type TurnTracker } from './turn.js';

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
 * waiting for active turns to settle NEVER blocks ordinary inputs (#63), while
 * the brief idle swap itself serializes concurrent submissions cleanly.
 *
 * Also owns:
 * - host-stop / entity-close cancellation (`abortForStop` / `resetAfterHostStop`),
 * - user `/stop` cancellation of queued refreshes (`interrupt`), tracked per
 *   aborted signal so concurrent `/stop` calls never overwrite each other and a
 *   throwing `runtime.interrupt()` still lets the caller close its display card,
 * - happens-before coalescing (`prepareCounter` / `lastCompletedPrepareId`) so
 *   back-to-back queued refreshes share a single swap without false coalescing,
 * - queued continuation signaling (`hasPendingRefresh`) while a projected
 *   refresh awaits idle so `turn.ended` carries `continues: true`,
 * - synchronous Gen-2 start handoff before releasing `swap` so concurrent
 *   completions (`prepareCompletion` / `submitCompletionInput`) join Gen 2
 *   instead of seeing an empty dead valley.
 */
export class LaunchRefreshGate {
  private swap: Promise<LaunchSwapOutcome> | null = null;
  private readonly preSubmit = new InFlightWork();
  /** Non-canceled refresh waits mapped to the `prepareCounter` observed on entry. */
  private readonly pendingTokens = new Map<object, number>();
  private prepareCounter = 0;
  private lastCompletedPrepareId = 0;
  /** Aborted synchronously when host stop or close begins so idle waits never strand shutdown. */
  private stopAbort = new AbortController();
  private interruptAbort = new AbortController();
  private readonly interruptSettlements = new WeakMap<
    AbortSignal,
    Promise<boolean>
  >();

  constructor(
    private readonly turns: TurnTracker,
    private readonly runtimeGeneration: RuntimeGeneration,
  ) {}

  /** Authoritative activity fact covering queued refreshes, swaps, and pre-submit handoff. */
  isBusy(): boolean {
    return (
      this.pendingTokens.size > 0 || this.swap !== null || !this.preSubmit.idle
    );
  }

  /**
   * True while at least one projected refresh wait is still pending for an
   * upcoming generation swap. While true, the retiring generation's `turn.ended`
   * is projected with `continues: true` so displays keep their open turn
   * surface alive while still rendering any terminal failure reason.
   */
  hasPendingRefresh(): boolean {
    return this.pendingTokens.size > 0;
  }

  /** Abort queued idle waits synchronously when close or host stop begins. */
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
   * Acquire pre-submit ownership for one submission, running an idle launch
   * refresh first when `launchRefresh` is supplied.
   *
   * Without `launchRefresh`, checks `swap === null` and enters `preSubmit` in
   * the same synchronous turn with zero microtask yield in between.
   */
  async acquireForSubmission(input: {
    readonly launchRefresh?: LaunchRefreshHook | undefined;
    readonly isActive: () => boolean;
    readonly beginStart: () => Promise<AgentRuntime | null>;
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
      performSwap: async (stopSignal) => {
        if (stopSignal.aborted || !input.isActive()) return false;
        const prepared = await launchRefresh.compose();
        if (prepared === null || stopSignal.aborted || !input.isActive()) {
          return false;
        }
        // Launch hooks have accepted this configuration. Finish the swap even
        // if user `/stop` canceled the turn that requested it, while aborting
        // cleanly if a host stop or entity close began while composing.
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
    // Clear pending tokens synchronously before awaiting runtime interrupt so
    // an active runtime's own `turn.ended(interrupted)` is not tagged `continues`.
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
    readonly performSwap: (stopSignal: AbortSignal) => Promise<boolean>;
    readonly beginStart: () => Promise<AgentRuntime | null>;
  }): Promise<RefreshAcquireResult> {
    const stopSignal = this.stopAbort.signal;
    const interruptSignal = this.interruptAbort.signal;
    const signal = AbortSignal.any([stopSignal, interruptSignal]);
    const observedPrepareId = this.prepareCounter;
    const token = {};
    this.pendingTokens.set(token, observedPrepareId);
    let acquired: {
      readonly leavePreSubmit: () => void;
      readonly startPromise: Promise<AgentRuntime | null> | null;
    } | null;
    try {
      acquired = await this.runRefresh({
        signal,
        stopSignal,
        token,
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
    readonly token: object;
    readonly observedPrepareId: number;
    readonly isActive: () => boolean;
    readonly performSwap: (stopSignal: AbortSignal) => Promise<boolean>;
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
        this.pendingTokens.delete(deps.token);
        return {
          leavePreSubmit: this.preSubmit.enter(),
          startPromise: null,
        };
      }
      const idle = await this.turns.waitIdle(deps.signal);
      if (!idle || !canRefresh()) return null;
      if (this.lastCompletedPrepareId > deps.observedPrepareId) continue;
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
        if (this.turns.hasUnsettled()) return { kind: 'retry' };
        const myPrepareId = (this.prepareCounter += 1);
        const swapped = await deps.performSwap(deps.stopSignal);
        if (!swapped) return { kind: 'stopped' };
        this.lastCompletedPrepareId = myPrepareId;
        if (!canRefresh()) return { kind: 'stopped' };
        // Evict this refresh and every coalesced waiter synchronously BEFORE
        // starting the next generation so its own `turn.ended` is not tagged
        // `continues`.
        this.pendingTokens.delete(deps.token);
        for (const [otherToken, otherObservedId] of this.pendingTokens) {
          if (otherObservedId < myPrepareId) {
            this.pendingTokens.delete(otherToken);
          }
        }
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

import { randomUUID } from 'node:crypto';
import type {
  AgentRuntimeInterruptOutcome,
  RuntimeAdmission,
  RuntimeCompletion,
  RuntimeSubmission,
} from '@excitedjs/dreamux-types';

import { InFlightWork } from '../../platform/in-flight-work.js';

export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export type TurnOutcome =
  | { status: 'completed'; resultText: string | null }
  | { status: 'failed'; error: Error }
  | { status: 'stopped' };

/**
 * One submission this entity is waiting on.
 *
 * Its receipt id and selected outcome remain available to request consumers.
 * Reporting and runtime settlement observation belong to AgentService; this
 * record holds only the accepted input's value and convergence fact.
 */
export interface Turn {
  readonly id: string;
  readonly settled: Promise<TurnOutcome>;
}

/**
 * The outcome of trying to get a {@link Turn}: either one, or a reason there
 * isn't one. `AgentService.submitRuntimeTurn` is what produces every value of
 * this type.
 *
 * Declared here rather than in `admission.ts`: that file's own
 * `AdmissionLedger` and result-mapping helpers (`toSubmissionResult`,
 * `failedAdmissionReason`, `asCompletionDeliveryResult`) operate on
 * `TurnAdmission` values without producing them, so the type belongs with its
 * producer.
 */
export type TurnAdmission =
  | { status: 'submitted'; turn: Turn }
  | { status: 'duplicate' | 'stopped' | 'skipped' | 'appended' }
  | { status: 'failed' | 'ambiguous'; error: Error };

export class EntityTurn implements Turn {
  readonly id = randomUUID();
  readonly settled: Promise<TurnOutcome>;
  private resolveSettled!: (outcome: TurnOutcome) => void;

  constructor() {
    this.settled = new Promise((resolve) => {
      this.resolveSettled = resolve;
    });
  }

  /** AgentService selects once, in the accepted runtime input's reaction. */
  settle(outcome: TurnOutcome): void {
    this.resolveSettled(outcome);
  }
}

type ObservedRuntimeAdmission =
  | { status: 'fulfilled'; admission: RuntimeAdmission }
  | { status: 'rejected'; error: Error };

function observeRuntimeAdmission(
  admission: Promise<RuntimeAdmission>,
): Promise<ObservedRuntimeAdmission> {
  return admission.then(
    (value) => ({ status: 'fulfilled', admission: value }),
    (error: unknown) => ({ status: 'rejected', error: asError(error) }),
  );
}

/**
 * Entity-owned serialization for provider admission and retained `EntityTurn`
 * convergence. Reporting policy stays in `AgentService`; this class tracks
 * only the ordered admission queue and unsettled turns.
 */
export class TurnTracker {
  private admissionContinuationTail: Promise<void> = Promise.resolve();
  private readonly retainedTurns = new Set<EntityTurn>();
  private inFlightAdmissions = 0;

  hasUnsettled(): boolean {
    return this.inFlightAdmissions > 0 || this.retainedTurns.size > 0;
  }

  submit(
    operation: () => Promise<RuntimeAdmission>,
    onSettled: (
      completion: RuntimeCompletion | null,
      outcome: TurnOutcome,
    ) => void,
  ): Promise<TurnAdmission> {
    this.inFlightAdmissions += 1;
    let admission: Promise<RuntimeAdmission>;
    try {
      admission = operation();
    } catch (error) {
      this.inFlightAdmissions -= 1;
      return Promise.resolve({ status: 'ambiguous', error: asError(error) });
    }
    const observed = observeRuntimeAdmission(admission);
    return this.enqueueContinuation(async () => {
      try {
        const result = await observed;
        if (result.status === 'rejected') {
          return { status: 'ambiguous', error: result.error };
        }
        if (result.admission.status !== 'submitted') {
          return result.admission;
        }
        const turn = this.attachSubmission(
          result.admission.submission,
          onSettled,
        );
        return { status: 'submitted', turn };
      } finally {
        this.inFlightAdmissions -= 1;
      }
    });
  }

  /**
   * Wait until every in-flight provider admission has resolved and every
   * accepted turn has settled, or return `false` immediately if `signal`
   * aborts (e.g., an interrupt cancels a queued launch refresh).
   */
  async waitIdle(signal?: AbortSignal): Promise<boolean> {
    while (true) {
      if (signal?.aborted) return false;
      await raceWithAbort(this.drainAdmissions(), signal);
      if (signal?.aborted) return false;
      if (!this.hasUnsettled()) return true;
      if (this.retainedTurns.size > 0) {
        await raceWithAbort(
          Promise.all(Array.from(this.retainedTurns, (turn) => turn.settled)),
          signal,
        );
      }
    }
  }

  /**
   * Wait for every admission continuation this entity has accepted. Admissions
   * run strictly in order, so the tail covers everything enqueued before it,
   * and the loop covers work enqueued while draining.
   */
  async drainAdmissions(): Promise<void> {
    let tail: Promise<void>;
    do {
      tail = this.admissionContinuationTail;
      await tail;
    } while (this.admissionContinuationTail !== tail);
  }

  /** Prove runtime stop selected every accepted input before releasing ownership. */
  async convergeRetained(entityName: string): Promise<void> {
    await Promise.resolve();
    if (this.retainedTurns.size > 0) {
      const ids = Array.from(this.retainedTurns, (turn) => turn.id);
      throw new Error(
        `runtime stop returned with ${ids.length} unsettled submission(s) for ` +
          `${entityName}: ${ids.join(', ')}`,
      );
    }
  }

  private enqueueContinuation<T>(task: () => Promise<T>): Promise<T> {
    const continuation = this.admissionContinuationTail.then(task, task);
    this.admissionContinuationTail = continuation.then(
      () => undefined,
      () => undefined,
    );
    return continuation;
  }

  private attachSubmission(
    submission: RuntimeSubmission,
    onSettled: (
      completion: RuntimeCompletion | null,
      outcome: TurnOutcome,
    ) => void,
  ): EntityTurn {
    const turn = new EntityTurn();
    this.retainedTurns.add(turn);
    void submission.settled.then(
      (settlement) => {
        const completion =
          settlement.kind === 'completion' ? settlement.completion : null;
        const outcome: TurnOutcome =
          settlement.kind === 'completion'
            ? settlement.completion.status === 'completed'
              ? {
                  status: 'completed',
                  resultText: settlement.completion.resultText,
                }
              : { status: 'failed', error: settlement.completion.error }
            : settlement.kind === 'failed'
              ? { status: 'failed', error: settlement.error }
              : { status: 'stopped' };
        turn.settle(outcome);
        this.retainedTurns.delete(turn);
        onSettled(completion, outcome);
      },
      (error: unknown) => {
        const outcome: TurnOutcome = {
          status: 'failed',
          error: asError(error),
        };
        turn.settle(outcome);
        this.retainedTurns.delete(turn);
        onSettled(null, outcome);
      },
    );
    return turn;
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

type LaunchSwapOutcome = 'retry' | 'stopped' | (() => void);

export type RefreshAcquireResult =
  | { readonly leavePreSubmit: () => void; readonly interruptedByUser: false }
  | { readonly leavePreSubmit: null; readonly interruptedByUser: boolean };

/**
 * Coordinates launch-refresh runtime swaps against ordinary submissions:
 * waiting for active turns to settle NEVER blocks ordinary inputs (#63), while
 * the brief idle swap itself serializes concurrent submissions cleanly.
 *
 * Also owns user `/stop` cancellation of queued refreshes so a cancelled
 * refresh never races ahead of an interrupt's terminal projection.
 *
 * `acquirePreSubmit()` checks `swap === null` and registers a pre-submit token
 * in the same synchronous turn with zero microtask yield in between, and
 * `runRefresh()` transfers a fresh pre-submit token synchronously before
 * releasing `swap`, so no submission can slip into a dying runtime.
 */
export class LaunchRefreshGate {
  private swap: Promise<LaunchSwapOutcome> | null = null;
  private readonly preSubmit = new InFlightWork();
  private pending = 0;
  private interruptAbort = new AbortController();
  private interruptInFlight: Promise<void> | null = null;

  async acquirePreSubmit(): Promise<() => void> {
    while (this.swap !== null) {
      await this.swap.catch(() => undefined);
    }
    return this.preSubmit.enter();
  }

  async interrupt(
    interruptRuntime: () => Promise<AgentRuntimeInterruptOutcome>,
    onCanceledIdleRefresh: () => void,
  ): Promise<AgentRuntimeInterruptOutcome> {
    const canceledRefresh = this.pending > 0;
    this.interruptAbort.abort();
    this.interruptAbort = new AbortController();
    const run = (async (): Promise<AgentRuntimeInterruptOutcome> => {
      const outcome = await interruptRuntime();
      if (outcome.status === 'idle' && canceledRefresh) {
        onCanceledIdleRefresh();
        return { status: 'interrupted' };
      }
      return outcome;
    })();
    const marker = run.then(
      () => undefined,
      () => undefined,
    );
    this.interruptInFlight = marker;
    try {
      return await run;
    } finally {
      if (this.interruptInFlight === marker) this.interruptInFlight = null;
    }
  }

  async runInterruptibleRefresh(deps: {
    readonly turns: TurnTracker;
    readonly stopSignal: AbortSignal;
    readonly isActive: () => boolean;
    readonly performSwap: () => Promise<boolean>;
  }): Promise<RefreshAcquireResult> {
    const interruptSignal = this.interruptAbort.signal;
    const signal = AbortSignal.any([deps.stopSignal, interruptSignal]);
    let leavePreSubmit: (() => void) | null;
    this.pending += 1;
    try {
      leavePreSubmit = await this.runRefresh({
        turns: deps.turns,
        signal,
        isActive: deps.isActive,
        performSwap: deps.performSwap,
      });
    } finally {
      this.pending -= 1;
    }
    if (leavePreSubmit !== null && !signal.aborted) {
      return { leavePreSubmit, interruptedByUser: false };
    }
    leavePreSubmit?.();
    const interruptedByUser =
      interruptSignal.aborted && !deps.stopSignal.aborted && deps.isActive();
    if (interruptedByUser) {
      await this.interruptInFlight?.catch(() => undefined);
    }
    return { leavePreSubmit: null, interruptedByUser };
  }

  async runRefresh(deps: {
    readonly turns: TurnTracker;
    readonly signal: AbortSignal;
    readonly isActive: () => boolean;
    readonly performSwap: () => Promise<boolean>;
  }): Promise<(() => void) | null> {
    const canRefresh = () => !deps.signal.aborted && deps.isActive();
    while (true) {
      const idle = await deps.turns.waitIdle(deps.signal);
      if (!idle || !canRefresh()) return null;
      if (this.swap !== null) {
        await raceWithAbort(
          this.swap.catch(() => undefined),
          deps.signal,
        );
        continue;
      }
      const task = (async (): Promise<LaunchSwapOutcome> => {
        await raceWithAbort(this.preSubmit.drain(), deps.signal);
        if (!canRefresh()) return 'stopped';
        if (deps.turns.hasUnsettled()) return 'retry';
        if (!(await deps.performSwap()) || !canRefresh()) return 'stopped';
        // Reserve pre-submit ownership synchronously BEFORE clearing `swap`
        // so another refresh cannot race ahead of this submission.
        return this.preSubmit.enter();
      })().finally(() => {
        if (this.swap === task) this.swap = null;
      });
      this.swap = task;
      const outcome = await task;
      if (outcome === 'retry') continue;
      if (outcome === 'stopped') return null;
      if (!canRefresh()) {
        outcome();
        return null;
      }
      return outcome;
    }
  }
}

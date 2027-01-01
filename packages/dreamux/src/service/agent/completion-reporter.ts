import type { RuntimeCompletion, TeammateRole } from '@excitedjs/dreamux-types';

import { InFlightWork } from '../../platform/in-flight-work.js';
import type {
  CompletionDeliveryPolicy,
  CompletionInitiator,
} from '../completion-router/index.js';
import { asError, type TurnOutcome } from './turn.js';

/**
 * Tracks one Agent entity's outgoing completion reports through
 * {@link CompletionDeliveryPolicy} and converges them on close or host stop.
 *
 * A report can reject after the turn that produced it has already retired;
 * this owner retains the first unobserved rejection until convergence so
 * teardown stays fail-loud without growing an unbounded failure list.
 */
export class AgentCompletionReporter {
  private readonly inFlight = new InFlightWork();
  private failure: Error | null = null;

  constructor(
    private readonly policy: CompletionDeliveryPolicy,
    private readonly source: string,
    private readonly role: TeammateRole,
  ) {}

  report(
    recipient: CompletionInitiator | null,
    completion: RuntimeCompletion | null,
    outcome: TurnOutcome | RuntimeCompletion,
  ): void {
    if (recipient === null) return;
    let delivery: Promise<void>;
    try {
      delivery = this.policy.deliverRuntime(recipient, completion, {
        kind: 'teammate',
        source: this.source,
        role: this.role,
        status: outcome.status,
        result: outcome.status === 'completed' ? outcome.resultText : null,
      });
    } catch (error) {
      this.failure ??= asError(error);
      return;
    }
    // A report can reject after its accepted input has already retired. Keep
    // that failure with the Agent, and record it before leaving the work set.
    this.inFlight.track(
      delivery.catch((error: unknown) => {
        this.failure ??= asError(error);
      }),
    );
  }

  async converge(): Promise<void> {
    await this.inFlight.drain();
    const failure = this.failure;
    this.failure = null;
    if (failure !== null) throw failure;
  }
}

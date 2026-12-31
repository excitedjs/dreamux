import { randomUUID } from 'node:crypto';
import type {
  DreamuxLogger,
  RuntimeActivity,
  TeammateRole,
} from '@excitedjs/dreamux-types';

import type {
  ConversationProjection,
  ProjectedAgent,
} from '../dispatcher-core-events/conversation-projection.js';
import type { AgentRuntimeStateStore } from './runtime-state.js';
import type { TeammateSubmitInput } from './submission.js';

/**
 * Single stateful owner of one Agent's conversation display stream.
 *
 * Tracks inputs already announced via `teammate.input` that have not yet been
 * handed off to `TurnTracker.submit` or settled directly, plus the monotonic
 * count of non-continuing `turn.ended` terminals projected on this stream.
 * Every display terminal — runtime-native or Core-synthesized — routes through
 * here so continuation signaling (`continues: true`) and terminal accounting
 * obey one uniform invariant.
 */
export class AgentDisplayStream {
  private readonly announcedQueuedWork = new Set<object>();
  private terminalEndSeq = 0;

  constructor(
    private readonly projection: ConversationProjection,
    private readonly state: AgentRuntimeStateStore,
    private readonly role: TeammateRole,
    private readonly log: DreamuxLogger,
  ) {}

  /**
   * Announce an admitted input on this Agent's display stream and track it as
   * queued work until the returned idempotent disposer runs on handoff or exit.
   */
  announceInput(input: TeammateSubmitInput): () => void {
    this.projection.projectInput(this.projectedAgent(), {
      source: input.source,
      sourceId: input.sourceId ?? null,
      text: input.text,
      notice: input.notice ?? null,
      occurredAt: Date.now(),
    });
    const token = {};
    this.announcedQueuedWork.add(token);
    return () => {
      this.announcedQueuedWork.delete(token);
    };
  }

  hasQueuedWork(): boolean {
    return this.announcedQueuedWork.size > 0;
  }

  /** Drop every pending queued-work token synchronously when host stop or close begins. */
  clearQueuedWork(): void {
    this.announcedQueuedWork.clear();
  }

  /** Monotonic count of non-continuing `turn.ended` events projected so far. */
  currentTerminalEndSeq(): number {
    return this.terminalEndSeq;
  }

  /** Project a runtime activity, tagging `turn.ended` with `continues: true` while queued work remains. */
  projectRuntimeActivity(activity: RuntimeActivity): void {
    const continues = activity.kind === 'turn.ended' && this.hasQueuedWork();
    if (activity.kind === 'turn.ended' && !continues) {
      this.terminalEndSeq += 1;
    }
    this.projection.projectActivity(
      this.projectedAgent(),
      activity,
      continues ? { continues: true } : undefined,
    );
  }

  /**
   * End the current display turn as failed for an input no runtime accepted.
   *
   * Continues only when another announced input is queued or another sibling
   * admission is still awaiting provider ACK — never merely because an earlier
   * retained turn is still running.
   */
  projectFailedEnd(
    reason: string,
    options: {
      readonly unsettledTurn: boolean;
      readonly hasInFlightAdmissions: boolean;
    },
  ): void {
    this.log.warn(
      {
        teammate: this.state.current().name,
        unsettled_turn: options.unsettledTurn,
        reason,
      },
      'ending the agent display as failed for an input no runtime accepted',
    );
    this.projectTurnEnd(
      'failed',
      reason,
      Date.now(),
      this.hasQueuedWork() || options.hasInFlightAdmissions,
    );
  }

  projectCompletedEnd(): void {
    this.projectTurnEnd('completed', null);
  }

  projectInterruptedEnd(): void {
    const occurredAt = Date.now();
    this.projection.projectActivity(this.projectedAgent(), {
      kind: 'turn.interrupted',
      id: randomUUID(),
      occurredAt,
    });
    this.projectTurnEnd('interrupted', null, occurredAt);
  }

  private projectTurnEnd(
    status: 'completed' | 'failed' | 'interrupted',
    reason: string | null,
    occurredAt = Date.now(),
    continues = this.hasQueuedWork(),
  ): void {
    if (!continues) this.terminalEndSeq += 1;
    this.projection.projectActivity(
      this.projectedAgent(),
      { kind: 'turn.ended', occurredAt, status, reason },
      continues ? { continues: true } : undefined,
    );
  }

  private projectedAgent(): ProjectedAgent {
    return { identity: this.state.current(), role: this.role };
  }
}

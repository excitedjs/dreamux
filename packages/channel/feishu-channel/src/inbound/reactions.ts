/**
 * Fail-open inbound reaction receipt (`Get` → `OnIt`) for `@`-mentioned group
 * messages and direct messages (`p2p`) routed to a Team (`string`) or
 * Dispatcher (`null`) whose effective COT display mode is `off`.
 *
 * Restores the original pre-COT add-then-cancel reaction lifecycle on a
 * strictly non-blocking, per-message serialized state machine without
 * heuristics over display-only `turn.ended` events:
 * - `markReceived` schedules `Get` without awaiting on the Core submit path;
 * - `markInProgress` upgrades `Get` → `OnIt` by adding `OnIt` first, storing
 *   it, and then removing `Get` (no zero-reaction flicker; failed `OnIt` keeps
 *   `Get`);
 * - `clearMessage` (on direct reply to `message_id`) latches reply-wins across
 *   every in-flight race; `clearRecipientChatInProgress` clears admitted `OnIt`
 *   and uncertain `Get` receipts when the recipient sends a top-level reply in
 *   that chat;
 * - `abortMessage` cancels/removes `Get` on non-admitted submissions without
 *   latching reply-wins so valid retries still receive `Get` → `OnIt`;
 * - `clearRecipient` / `close` clean up on Team close, `/cot on`,
 *   `/cot verbose`, or teardown.
 */
import type { DreamuxLogger } from '@excitedjs/dreamux-types';
import { errorInfo } from '@excitedjs/dreamux-utils';

import type { FeishuBot } from '../bot.js';
import { runFeishuBoundedOperation } from '../feishu-bounded-operation.js';

export const RECEIVED_REACTION_EMOJI = 'Get';
export const IN_PROGRESS_REACTION_EMOJI = 'OnIt';
export const MAX_PENDING_REACTION_CLEARS = 1024;
export const MAX_ACTIVE_REACTION_TRACKS = 1024;
const FEISHU_REACTION_OPERATION_TIMEOUT_MS = 2_000;

interface ActiveReaction {
  readonly emoji: string;
  readonly reactionId: string;
}

interface MessageReactionTrack {
  recipient: string | null;
  chatId: string;
  desired: 'received' | 'in_progress' | 'cleared';
  /** True once Core submission settled (`submitted` or uncertain), so a top-level reply in that chat may clear it. */
  topLevelClearable: boolean;
  active: ActiveReaction | null;
  running: boolean;
}

export interface FeishuInboundReactionsOptions {
  readonly bot: Pick<FeishuBot, 'addReaction' | 'removeReaction'>;
  readonly log: DreamuxLogger;
  readonly dispatcherId: string;
  readonly operationTimeoutMs?: number;
}

export class FeishuInboundReactions {
  private readonly tracks = new Map<string, MessageReactionTrack>();
  private readonly clearedMessages = new Set<string>();
  private readonly activePumps = new Set<Promise<void>>();
  private readonly operationTimeoutMs: number;
  private closed = false;

  constructor(private readonly opts: FeishuInboundReactionsOptions) {
    this.operationTimeoutMs =
      opts.operationTimeoutMs ?? FEISHU_REACTION_OPERATION_TIMEOUT_MS;
  }

  /**
   * Begin non-blocking `Get` receipt for an accepted `@`-mentioned message.
   * Returns `true` when this call claimed tracking for `messageId`, or `false`
   * when the message is already actively tracked, already replied to, or
   * closing. If a prior non-admitted submission is still clearing
   * asynchronously (`desired === 'cleared'` and not latched as replied),
   * revive that track so a valid retry still receives `Get` → `OnIt`.
   */
  markReceived(
    messageId: string,
    recipient: string | null,
    chatId: string = '',
  ): boolean {
    if (this.closed || messageId === '') return false;
    if (this.clearedMessages.has(messageId)) return false;
    const existing = this.tracks.get(messageId);
    if (existing !== undefined) {
      if (existing.desired !== 'cleared') return false;
      existing.recipient = recipient;
      existing.chatId = chatId;
      existing.desired = 'received';
      existing.topLevelClearable = false;
      this.kick(messageId);
      return true;
    }
    this.evictOverflowTracks();
    this.tracks.set(messageId, {
      recipient,
      chatId,
      desired: 'received',
      topLevelClearable: false,
      active: null,
      running: false,
    });
    this.kick(messageId);
    return true;
  }

  /** Upgrade a tracked message's reaction from `Get` to `OnIt` (add-then-cancel). */
  markInProgress(messageId: string): void {
    if (this.closed || messageId === '') return;
    const track = this.tracks.get(messageId);
    if (track === undefined || track.desired === 'cleared') return;
    track.desired = 'in_progress';
    track.topLevelClearable = true;
    this.kick(messageId);
  }

  /**
   * Mark a tracked message whose submit returned an uncertain outcome
   * (`ambiguous`, non-shutdown `error`, or thrown transport exception) so `Get`
   * stays visible and can also be cleared by a top-level Team reply in that chat.
   */
  markUncertain(messageId: string): void {
    if (this.closed || messageId === '') return;
    const track = this.tracks.get(messageId);
    if (track === undefined || track.desired === 'cleared') return;
    track.topLevelClearable = true;
    if (!track.running && track.active === null) {
      this.tracks.delete(messageId);
    }
  }

  /**
   * Clear any active or in-flight reaction because a visible reply landed for
   * `messageId` (reply-wins latch: blocks racing/late `markReceived` / `markInProgress`).
   */
  clearMessage(messageId: string): void {
    if (messageId === '') return;
    this.rememberCleared(messageId);
    this.clearTrack(messageId);
  }

  /**
   * Clear settled (`in_progress` or uncertain `received`) reactions for
   * `recipient` (`string` Team name or `null` Dispatcher) in `chatId` when it
   * sends a reply without explicitly naming a `message_id`, leaving
   * still-in-flight pre-admission `Get` receipts untouched.
   */
  clearRecipientChatInProgress(recipient: string | null, chatId: string): void {
    for (const [messageId, track] of [...this.tracks]) {
      if (
        track.recipient === recipient &&
        track.chatId === chatId &&
        track.desired !== 'cleared' &&
        track.topLevelClearable
      ) {
        this.clearTrack(messageId);
      }
    }
  }

  /**
   * Cancel/remove a tracked reaction without latching `messageId` as replied
   * (used on non-admitted submissions so a valid retry can still show `Get` -> `OnIt`).
   */
  abortMessage(messageId: string): void {
    if (messageId === '') return;
    this.clearTrack(messageId);
  }

  /** Clear every tracked reaction belonging to `recipient` (e.g. team closed or COT re-enabled). */
  clearRecipient(recipient: string | null): void {
    for (const [messageId, track] of [...this.tracks]) {
      if (track.recipient === recipient) {
        this.clearTrack(messageId);
      }
    }
  }

  /** Number of currently tracked message entries (for tests). */
  trackedCount(): number {
    return this.tracks.size;
  }

  /** Fence future additions and drain active cleanup within a bounded window. */
  async close(): Promise<void> {
    this.closed = true;
    for (const messageId of [...this.tracks.keys()]) {
      this.clearTrack(messageId);
    }
    if (this.activePumps.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.drain(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.operationTimeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Wait until all currently scheduled reaction transitions settle (for tests). */
  async drain(): Promise<void> {
    while (this.activePumps.size > 0) {
      await Promise.all([...this.activePumps]);
    }
  }

  private clearTrack(messageId: string): void {
    const track = this.tracks.get(messageId);
    if (track === undefined) return;
    track.desired = 'cleared';
    if (!track.running && track.active === null) {
      this.tracks.delete(messageId);
      return;
    }
    this.kick(messageId);
  }

  private evictOverflowTracks(): void {
    while (this.tracks.size >= MAX_ACTIVE_REACTION_TRACKS) {
      let victimId: string | undefined;
      for (const [id, track] of this.tracks) {
        if (!track.running && track.active === null) {
          victimId = id;
          break;
        }
      }
      if (victimId === undefined) {
        const oldest = this.tracks.keys().next().value;
        if (typeof oldest !== 'string') return;
        victimId = oldest;
      }
      const victim = this.tracks.get(victimId);
      this.tracks.delete(victimId);
      if (victim === undefined) continue;
      victim.desired = 'cleared';
      const active = victim.active;
      if (active !== null) {
        victim.active = null;
        const cleanup = this.removeReactionBounded(
          victimId,
          active.reactionId,
          active.emoji,
        ).finally(() => {
          this.activePumps.delete(cleanup);
        });
        this.activePumps.add(cleanup);
      }
    }
  }

  private kick(messageId: string): void {
    const track = this.tracks.get(messageId);
    if (track === undefined || track.running) return;
    track.running = true;
    const pump = this.runPump(messageId, track).finally(() => {
      this.activePumps.delete(pump);
    });
    this.activePumps.add(pump);
  }

  private isCleared(track: MessageReactionTrack): boolean {
    return track.desired === 'cleared' || this.closed;
  }

  private async runPump(
    messageId: string,
    track: MessageReactionTrack,
  ): Promise<void> {
    try {
      for (;;) {
        if (this.isCleared(track)) {
          if (track.active === null) break;
          const toRemove = track.active;
          track.active = null;
          await this.removeReactionBounded(
            messageId,
            toRemove.reactionId,
            toRemove.emoji,
          );
          continue;
        }
        if (track.desired === 'received') {
          if (track.active?.emoji === RECEIVED_REACTION_EMOJI) break;
          const previous = track.active;
          const reactionId = await this.addReactionBounded(
            messageId,
            RECEIVED_REACTION_EMOJI,
            'received',
          );
          if (reactionId === '') {
            if (!this.isCleared(track) && track.desired === 'received') break;
            continue;
          }
          if (this.isCleared(track)) {
            await this.removeReactionBounded(
              messageId,
              reactionId,
              RECEIVED_REACTION_EMOJI,
            );
            continue;
          }
          track.active = { emoji: RECEIVED_REACTION_EMOJI, reactionId };
          if (previous !== null) {
            await this.removeReactionBounded(
              messageId,
              previous.reactionId,
              previous.emoji,
            );
          }
          continue;
        }
        if (track.active?.emoji === IN_PROGRESS_REACTION_EMOJI) break;
        const previous = track.active;
        const reactionId = await this.addReactionBounded(
          messageId,
          IN_PROGRESS_REACTION_EMOJI,
          'in_progress',
        );
        if (reactionId === '') {
          if (this.isCleared(track)) continue;
          break;
        }
        if (this.isCleared(track)) {
          await this.removeReactionBounded(
            messageId,
            reactionId,
            IN_PROGRESS_REACTION_EMOJI,
          );
          continue;
        }
        track.active = { emoji: IN_PROGRESS_REACTION_EMOJI, reactionId };
        if (previous !== null) {
          await this.removeReactionBounded(
            messageId,
            previous.reactionId,
            previous.emoji,
          );
        }
      }
    } finally {
      track.running = false;
      if (
        track.active === null &&
        (this.isCleared(track) || track.topLevelClearable) &&
        this.tracks.get(messageId) === track
      ) {
        this.tracks.delete(messageId);
      }
    }
  }

  private async addReactionBounded(
    messageId: string,
    emoji: string,
    state: 'received' | 'in_progress',
  ): Promise<string> {
    try {
      const reactionId = await runFeishuBoundedOperation({
        operation: () => this.opts.bot.addReaction(messageId, emoji),
        deadlineAt: Date.now() + this.operationTimeoutMs,
        onLateValue: (lateReactionId) => {
          if (lateReactionId !== '') {
            void this.removeReactionBounded(messageId, lateReactionId, emoji);
          }
        },
      });
      if (reactionId === '') {
        this.opts.log.warn(
          { dispatcher_id: this.opts.dispatcherId, message_id: messageId },
          `Feishu returned no reaction_id for the ${state} reaction`,
        );
      }
      return reactionId;
    } catch (err) {
      this.opts.log.warn(
        {
          dispatcher_id: this.opts.dispatcherId,
          message_id: messageId,
          err: errorInfo(err),
        },
        `failed to add the ${state} reaction`,
      );
      return '';
    }
  }

  private async removeReactionBounded(
    messageId: string,
    reactionId: string,
    emoji: string,
  ): Promise<void> {
    const remove = this.opts.bot.removeReaction;
    if (remove === undefined || reactionId === '') return;
    try {
      await runFeishuBoundedOperation({
        operation: () => remove(messageId, reactionId),
        deadlineAt: Date.now() + this.operationTimeoutMs,
      });
    } catch (err) {
      this.opts.log.warn(
        {
          dispatcher_id: this.opts.dispatcherId,
          message_id: messageId,
          emoji,
          err: errorInfo(err),
        },
        'failed to clear inbound reaction',
      );
    }
  }

  private rememberCleared(messageId: string): void {
    this.clearedMessages.add(messageId);
    while (this.clearedMessages.size > MAX_PENDING_REACTION_CLEARS) {
      const oldest = this.clearedMessages.values().next().value;
      if (typeof oldest !== 'string') return;
      this.clearedMessages.delete(oldest);
    }
  }
}

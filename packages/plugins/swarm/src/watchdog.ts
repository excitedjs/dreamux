import type { DreamuxLogger } from '@excitedjs/dreamux-types';

import { isMemberCollaborating } from './mentions.js';
import {
  COORDINATOR_ALIAS,
  type SwarmBoardEntry,
  type SwarmPluginConfig,
  type SwarmStateFile,
} from './types.js';

export interface StallWatchdogAlert {
  readonly targetAlias: string;
  readonly channel: string;
  readonly seq: number;
  readonly text: string;
}

export interface StallWatchdogHost {
  readSnapshot(): Promise<{
    readonly state: SwarmStateFile;
    readonly board: readonly SwarmBoardEntry[];
  }>;
  isLeaderBusy(): boolean;
  listBusyConcreteNames(): Promise<ReadonlySet<string>>;
  postStallAlert(alert: StallWatchdogAlert): Promise<void>;
}

const DONE_MARKER = /\[done\]/i;

/**
 * Zero-token deterministic stall watchdog.
 *
 * Polls on an unreffed interval while Swarm is active, inspecting only local
 * board state and Core's authoritative `busy` facts (never calling a model).
 * Deduplication and cooldown are derived directly from persisted `kind: 'stall'`
 * entries in `board.jsonl`, so rebuilds never re-alert the same stagnant seq
 * and a failed write never blocks a retry.
 *
 * Goes dormant when the latest non-`[stall]` post carries `[done]`, when no
 * live workers exist, or when there are neither unanswered mentions nor unread
 * posts. When stalled, picks ONE single responsible target and alerts only it.
 */
export class StallWatchdog {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private stopped = false;

  constructor(
    private readonly config: SwarmPluginConfig,
    private readonly host: StallWatchdogHost,
    private readonly log: DreamuxLogger,
  ) {}

  start(): void {
    if (this.stopped || this.timer !== null) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.config.stallCheckIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Exposed for deterministic unit and integration testing. */
  async tick(now = Date.now()): Promise<boolean> {
    if (this.stopped || this.running) return false;
    this.running = true;
    try {
      const initial = await this.host.readSnapshot();
      if (this.stopped) return false;
      const candidate = evaluateStallCandidate(
        initial.state,
        initial.board,
        now,
        this.config.stallIdleThresholdMs,
        this.config.stallCooldownMs,
      );
      if (candidate === null) return false;

      if (this.host.isLeaderBusy()) return false;
      const busySet = await this.host.listBusyConcreteNames();
      if (this.stopped) return false;

      const liveMembers = Object.values(initial.state.members).filter((m) =>
        isMemberCollaborating(initial.state, m),
      );
      if (liveMembers.some((m) => busySet.has(m.concreteName))) return false;

      // Re-verify board/state after async Core query before posting.
      const fresh = await this.host.readSnapshot();
      if (this.stopped || this.host.isLeaderBusy()) return false;
      const verified = evaluateStallCandidate(
        fresh.state,
        fresh.board,
        now,
        this.config.stallIdleThresholdMs,
        this.config.stallCooldownMs,
      );
      if (verified === null) return false;

      await this.host.postStallAlert({
        targetAlias: verified.targetAlias,
        channel: verified.channel,
        seq: verified.triggerSeq,
        text: `[stall] @${verified.targetAlias} ${verified.reason} (#${verified.triggerSeq} in #${verified.channel}) while all members are idle. Call read_board(since=${Math.max(0, verified.triggerSeq - 1)}, channel="${verified.channel}") to unblock or post [done].`,
      });
      return true;
    } catch (error) {
      this.log.warn({ err: String(error) }, 'swarm stall watchdog tick failed');
      return false;
    } finally {
      this.running = false;
    }
  }
}

interface StallCandidate {
  readonly targetAlias: string;
  readonly channel: string;
  readonly triggerSeq: number;
  readonly reason: string;
}

function evaluateStallCandidate(
  state: SwarmStateFile,
  board: readonly SwarmBoardEntry[],
  now: number,
  idleThresholdMs: number,
  cooldownMs: number,
): StallCandidate | null {
  if (!state.active) return null;
  const liveMembers = Object.values(state.members).filter((m) =>
    isMemberCollaborating(state, m),
  );
  if (liveMembers.length === 0) return null;

  const isArchived = (channel: string): boolean => {
    const ch = state.channels[channel];
    return ch === undefined || ch.archived;
  };

  const lastRealPost = findLastEntry(board, (e) => e.kind !== 'stall');
  if (lastRealPost === null) return null;
  if (DONE_MARKER.test(lastRealPost.text)) return null;

  if (now - lastRealPost.ts < idleThresholdMs) return null;

  // Durable dedupe & cooldown derived from persisted `kind: 'stall'` entries.
  const lastStallPost = findLastEntry(board, (e) => e.kind === 'stall');
  if (lastStallPost !== null) {
    if (lastStallPost.seq > lastRealPost.seq) return null;
    if (now - lastStallPost.ts < cooldownMs) return null;
  }

  // Track latest real post seq per (author, channel) to detect read-but-unanswered mentions.
  const lastReplySeq = new Map<string, number>();
  for (const entry of board) {
    if (entry.kind === 'stall') continue;
    lastReplySeq.set(`${entry.from}\0${entry.channel}`, entry.seq);
  }

  // Priority 1: unanswered @mention in an active (non-archived) channel.
  for (const entry of board) {
    if (entry.kind === 'stall') continue;
    if (isArchived(entry.channel)) continue;
    for (const mentioned of entry.mentions) {
      if (mentioned === COORDINATOR_ALIAS) {
        const repliedSeq =
          lastReplySeq.get(`${COORDINATOR_ALIAS}\0${entry.channel}`) ?? 0;
        if (repliedSeq > entry.seq) continue;
        const cursor = state.coordinatorReadSeq[entry.channel] ?? 0;
        return {
          targetAlias: COORDINATOR_ALIAS,
          channel: entry.channel,
          triggerSeq: entry.seq,
          reason:
            entry.seq > cursor
              ? 'has an unread mention'
              : 'has an unanswered mention',
        };
      }
      const member = state.members[mentioned];
      if (
        member !== undefined &&
        isMemberCollaborating(state, member) &&
        member.channels.includes(entry.channel)
      ) {
        const repliedSeq =
          lastReplySeq.get(`${member.alias}\0${entry.channel}`) ?? 0;
        if (repliedSeq > entry.seq) continue;
        const cursor = member.readSeq[entry.channel] ?? 0;
        return {
          targetAlias: member.alias,
          channel: entry.channel,
          triggerSeq: entry.seq,
          reason:
            entry.seq > cursor
              ? 'has an unread mention'
              : 'has an unanswered mention',
        };
      }
    }
  }

  // Priority 2: unread plain post in an active (non-archived) channel.
  for (const entry of board) {
    if (entry.kind === 'stall') continue;
    if (isArchived(entry.channel)) continue;
    if (entry.from !== COORDINATOR_ALIAS) {
      const coordCursor = state.coordinatorReadSeq[entry.channel] ?? 0;
      if (entry.seq > coordCursor) {
        return {
          targetAlias: COORDINATOR_ALIAS,
          channel: entry.channel,
          triggerSeq: entry.seq,
          reason: 'has an unread board post',
        };
      }
    }
    for (const member of liveMembers) {
      if (entry.from === member.alias) continue;
      if (!member.channels.includes(entry.channel)) continue;
      const cursor = member.readSeq[entry.channel] ?? 0;
      if (entry.seq > cursor) {
        return {
          targetAlias: member.alias,
          channel: entry.channel,
          triggerSeq: entry.seq,
          reason: 'has an unread board post',
        };
      }
    }
  }

  return null;
}

function findLastEntry(
  board: readonly SwarmBoardEntry[],
  predicate: (entry: SwarmBoardEntry) => boolean,
): SwarmBoardEntry | null {
  for (let i = board.length - 1; i >= 0; i -= 1) {
    const entry = board[i]!;
    if (predicate(entry)) return entry;
  }
  return null;
}

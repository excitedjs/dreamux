import type {
  DreamuxLogger,
  TeamPluginMemberSummary,
} from '@excitedjs/dreamux-types';

import { isMemberCollaborating } from './mentions.js';
import {
  COORDINATOR_ALIAS,
  type SwarmBoardEntry,
  type SwarmMemberRecord,
  type SwarmPluginConfig,
  type SwarmStateFile,
} from './types.js';

export interface StallWatchdogAlert {
  readonly targetAlias: string;
  readonly channel: string;
  readonly seq: number;
  readonly text: string;
}

export type WatchdogCoreMember = Pick<
  TeamPluginMemberSummary,
  'name' | 'busy' | 'status'
>;

export interface StallWatchdogHost {
  readSnapshot(): Promise<{
    readonly state: SwarmStateFile;
    readonly board: readonly SwarmBoardEntry[];
  }>;
  isLeaderBusy(): boolean;
  listCoreMembers(): Promise<readonly WatchdogCoreMember[]>;
  /**
   * Evaluate against authoritative store state and atomically append the
   * `[stall]` board entry inside a single store lock; emit and deliver
   * doorbells outside the lock.
   */
  commitStallAlert(
    evaluate: (
      state: SwarmStateFile,
      board: readonly SwarmBoardEntry[],
    ) => StallWatchdogAlert | null,
  ): Promise<boolean>;
}

const DONE_MARKER = /\[done\]/i;

/**
 * Zero-token deterministic stall watchdog.
 *
 * Polls on an unreffed interval while Swarm is active, inspecting only local
 * board state and Core's authoritative `busy` / `status` facts (never calling
 * a model). Deduplication and cooldown are derived directly from persisted
 * `kind: 'stall'` entries in `board.jsonl`, so rebuilds never re-alert the
 * same stagnant seq and a failed write never blocks a retry.
 *
 * Goes dormant after a coordinator `[done]` post (with no `@mentions`), when
 * no live non-closed workers exist, or when there are neither unanswered
 * mentions nor unread posts in the current round. Only evaluates board entries
 * strictly after the latest coordinator `[done]` post so a new round in the
 * same Team never alerts on stale posts from an earlier completed round.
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
      if (this.host.isLeaderBusy()) return false;
      const initial = await this.host.readSnapshot();
      if (this.stopped) return false;
      const candidate = evaluateStallCandidate(
        initial.state,
        initial.board,
        now,
        this.config.stallIdleThresholdMs,
        this.config.stallCooldownMs,
        null,
      );
      if (candidate === null) return false;

      if (this.host.isLeaderBusy()) return false;
      const coreMembers = await this.host.listCoreMembers();
      if (this.stopped || this.host.isLeaderBusy()) return false;

      const coreByConcrete = new Map(coreMembers.map((m) => [m.name, m]));
      if (hasBusyActiveMember(initial.state, coreByConcrete)) return false;

      return await this.host.commitStallAlert((state, board) => {
        if (this.stopped || this.host.isLeaderBusy()) return null;
        if (hasBusyActiveMember(state, coreByConcrete)) return null;
        const verified = evaluateStallCandidate(
          state,
          board,
          now,
          this.config.stallIdleThresholdMs,
          this.config.stallCooldownMs,
          coreByConcrete,
        );
        if (verified === null) return null;
        return {
          targetAlias: verified.targetAlias,
          channel: verified.channel,
          seq: verified.triggerSeq,
          text: `[stall] @${verified.targetAlias} ${verified.reason} (#${verified.triggerSeq} in #${verified.channel}) while all members are idle. Call read_board(since=${Math.max(0, verified.triggerSeq - 1)}, channel="${verified.channel}") to unblock or post [done].`,
        };
      });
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

function isActiveWatchdogMember(
  state: SwarmStateFile,
  member: SwarmMemberRecord,
  coreByConcrete: ReadonlyMap<string, WatchdogCoreMember> | null,
): boolean {
  if (!isMemberCollaborating(state, member)) return false;
  return coreByConcrete?.get(member.concreteName)?.status !== 'closed';
}

function hasBusyActiveMember(
  state: SwarmStateFile,
  coreByConcrete: ReadonlyMap<string, WatchdogCoreMember>,
): boolean {
  for (const member of Object.values(state.members)) {
    if (!isActiveWatchdogMember(state, member, coreByConcrete)) continue;
    if (coreByConcrete.get(member.concreteName)?.busy === true) return true;
  }
  return false;
}

function isSwarmDonePost(entry: SwarmBoardEntry): boolean {
  return (
    entry.kind !== 'stall' &&
    entry.from === COORDINATOR_ALIAS &&
    entry.mentions.length === 0 &&
    DONE_MARKER.test(entry.text)
  );
}

function evaluateStallCandidate(
  state: SwarmStateFile,
  board: readonly SwarmBoardEntry[],
  now: number,
  idleThresholdMs: number,
  cooldownMs: number,
  coreByConcrete: ReadonlyMap<string, WatchdogCoreMember> | null,
): StallCandidate | null {
  if (!state.active) return null;
  const liveMembers = Object.values(state.members).filter((m) =>
    isActiveWatchdogMember(state, m, coreByConcrete),
  );
  if (liveMembers.length === 0) return null;

  const isArchived = (channel: string): boolean => {
    const ch = state.channels[channel];
    return ch === undefined || ch.archived;
  };

  // Only evaluate board entries strictly after the latest coordinator `[done]` post.
  let lastDoneIndex = -1;
  for (let i = board.length - 1; i >= 0; i -= 1) {
    if (isSwarmDonePost(board[i]!)) {
      lastDoneIndex = i;
      break;
    }
  }
  const epochBoard =
    lastDoneIndex >= 0 ? board.slice(lastDoneIndex + 1) : board;

  const lastRealPost = findLastEntry(epochBoard, (e) => e.kind !== 'stall');
  if (lastRealPost === null) return null;
  if (now - lastRealPost.ts < idleThresholdMs) return null;

  // Durable dedupe & cooldown derived from persisted `kind: 'stall'` entries.
  const lastStallPost = findLastEntry(epochBoard, (e) => e.kind === 'stall');
  if (lastStallPost !== null) {
    if (lastStallPost.seq > lastRealPost.seq) return null;
    if (now - lastStallPost.ts < cooldownMs) return null;
  }

  // Track latest real post seq per (author, channel) and per author (for cross-channel replies).
  const lastReplyByChannel = new Map<string, number>();
  const lastReplyByAuthor = new Map<string, number>();
  for (const entry of epochBoard) {
    if (entry.kind === 'stall') continue;
    lastReplyByChannel.set(`${entry.from}\0${entry.channel}`, entry.seq);
    lastReplyByAuthor.set(entry.from, entry.seq);
  }

  // Priority 1: unanswered @mention in an active (non-archived) channel.
  for (const entry of epochBoard) {
    if (entry.kind === 'stall') continue;
    if (isArchived(entry.channel)) continue;
    for (const mentioned of entry.mentions) {
      if (mentioned === COORDINATOR_ALIAS) {
        const repliedSeq =
          lastReplyByChannel.get(`${COORDINATOR_ALIAS}\0${entry.channel}`) ?? 0;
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
        isActiveWatchdogMember(state, member, coreByConcrete)
      ) {
        const subscribed = member.channels.includes(entry.channel);
        const repliedSeq = subscribed
          ? (lastReplyByChannel.get(`${member.alias}\0${entry.channel}`) ?? 0)
          : (lastReplyByAuthor.get(member.alias) ?? 0);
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
  for (const entry of epochBoard) {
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

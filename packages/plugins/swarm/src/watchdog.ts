import type {
  DreamuxLogger,
  TeamPluginMemberSummary,
} from '@excitedjs/dreamux-types';

import { stripBoardCode } from './mentions.js';
import {
  COORDINATOR_ALIAS,
  DEFAULT_CHANNEL,
  type SwarmBoardEntry,
  type SwarmMemberRecord,
  type SwarmPluginConfig,
  type SwarmStateFile,
} from './types.js';

export interface StallWatchdogAlert {
  readonly targetAlias: string;
  readonly channel: string;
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

const DONE_MARKER = /^\[done\](?:\s|$)/i;

/**
 * Zero-token deterministic stall watchdog.
 *
 * Polls on an unreffed interval while Swarm is active, inspecting only local
 * board state and Core's authoritative `busy` / `status` facts (never calling
 * a model). Deduplication and cooldown are derived directly from persisted
 * `kind: 'stall'` entries in `board.jsonl`, so rebuilds never re-alert the
 * same stagnant seq and a failed write never blocks a retry.
 *
 * Each quiet interval gets one alert to the responsible member and may get
 * one escalation to the coordinator. A main-channel coordinator `[done]`
 * starts a new epoch so completed rounds never contribute stale posts.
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
        const { seq, channel } = verified.trigger;
        return {
          targetAlias: verified.targetAlias,
          channel:
            state.channels[channel]?.archived === false
              ? channel
              : DEFAULT_CHANNEL,
          text: `[stall] @${verified.targetAlias} ${verified.reason} (#${seq} in #${channel}) while all members are idle. Call read_board(since=${seq - 1}, channel="${channel}") to review the context, assign the next step, or post [done] in #main.`,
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
  readonly trigger: SwarmBoardEntry;
  readonly reason: string;
}

function isActiveWatchdogMember(
  member: SwarmMemberRecord,
  coreByConcrete: ReadonlyMap<string, WatchdogCoreMember> | null,
): boolean {
  if (member.killed) return false;
  if (coreByConcrete === null) return true;
  const core = coreByConcrete.get(member.concreteName);
  return core !== undefined && core.status !== 'closed';
}

function hasBusyActiveMember(
  state: SwarmStateFile,
  coreByConcrete: ReadonlyMap<string, WatchdogCoreMember>,
): boolean {
  for (const member of Object.values(state.members)) {
    if (!isActiveWatchdogMember(member, coreByConcrete)) continue;
    if (coreByConcrete.get(member.concreteName)?.busy === true) return true;
  }
  return false;
}

function isSwarmDonePost(entry: SwarmBoardEntry): boolean {
  return (
    entry.kind !== 'stall' &&
    entry.from === COORDINATOR_ALIAS &&
    entry.channel === DEFAULT_CHANNEL &&
    entry.mentions.length === 0 &&
    DONE_MARKER.test(stripBoardCode(entry.text).trimStart())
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
    isActiveWatchdogMember(m, coreByConcrete),
  );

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

  const stalls = epochBoard.filter(
    (entry) => entry.kind === 'stall' && entry.seq > lastRealPost.seq,
  );
  const firstStall = stalls[0];
  if (firstStall !== undefined) {
    if (
      stalls.length > 1 ||
      firstStall.mentions.includes(COORDINATOR_ALIAS) ||
      now - firstStall.ts < cooldownMs
    )
      return null;
    return {
      targetAlias: COORDINATOR_ALIAS,
      trigger: firstStall,
      reason: `needs to follow up after the alert to @${firstStall.mentions[0]}`,
    };
  }

  // Mentions and replies can cross channels.
  const lastReplyByAuthor = new Map<string, number>();
  for (const entry of epochBoard) {
    if (entry.kind === 'stall') continue;
    lastReplyByAuthor.set(entry.from, entry.seq);
  }

  // Priority 1: unanswered @mention in an active (non-archived) channel.
  for (const entry of epochBoard) {
    if (entry.kind === 'stall') continue;
    if (isArchived(entry.channel)) continue;
    for (const mentioned of entry.mentions) {
      if ((lastReplyByAuthor.get(mentioned) ?? 0) > entry.seq) continue;
      if (mentioned === COORDINATOR_ALIAS) {
        const cursor = state.coordinatorReadSeq[entry.channel] ?? 0;
        return {
          targetAlias: COORDINATOR_ALIAS,
          trigger: entry,
          reason:
            entry.seq > cursor
              ? 'has an unread mention'
              : 'has an unanswered mention',
        };
      }
      const member = state.members[mentioned];
      if (
        member !== undefined &&
        isActiveWatchdogMember(member, coreByConcrete)
      ) {
        const cursor = member.readSeq[entry.channel] ?? 0;
        return {
          targetAlias: member.alias,
          trigger: entry,
          reason:
            entry.seq > cursor
              ? 'has an unread mention'
              : 'has an unanswered mention',
        };
      }
    }
  }

  // Priority 2: unread plain posts in an active channel.
  for (const entry of epochBoard) {
    if (entry.kind === 'stall') continue;
    if (entry.mentions.length > 0) continue;
    if (isArchived(entry.channel)) continue;
    if (entry.from !== COORDINATOR_ALIAS) {
      const coordCursor = state.coordinatorReadSeq[entry.channel] ?? 0;
      if (entry.seq > coordCursor) {
        return {
          targetAlias: COORDINATOR_ALIAS,
          trigger: entry,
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
          trigger: entry,
          reason: 'has an unread board post',
        };
      }
    }
  }

  // Priority 3: a round with no outstanding reads or replies still needs closure.
  return {
    targetAlias: COORDINATOR_ALIAS,
    trigger: lastRealPost,
    reason: 'needs to move the swarm forward or close the round',
  };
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

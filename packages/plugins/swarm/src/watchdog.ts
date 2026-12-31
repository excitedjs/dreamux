import type {
  DreamuxLogger,
  TeamPluginMemberSummary,
} from '@excitedjs/dreamux-types';

import {
  COORDINATOR_ALIAS,
  DEFAULT_CHANNEL,
  getOwn,
  type SwarmBoardEntry,
  type SwarmMemberRecord,
  type SwarmPluginConfig,
  type SwarmStateFile,
  type WatchdogEpochView,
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
  isLeaderBusy(): boolean;
  /**
   * Run a read-only epoch inspection under the store lock without copying
   * state or board arrays. Never invokes Core APIs while holding the lock.
   */
  readEpoch<T>(fn: (epoch: WatchdogEpochView) => Promise<T> | T): Promise<T>;
  listCoreMembers(): Promise<readonly WatchdogCoreMember[]>;
  /**
   * Synchronous O(1) re-check and atomic `[stall]` append inside a single
   * store lock; emits `board.posted` and delivers doorbells outside the lock.
   */
  commitStallAlert(
    evaluate: (epoch: WatchdogEpochView) => StallWatchdogAlert | null,
  ): Promise<boolean>;
}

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

      // 1. O(1) zero-disk pre-check under store lock: short-circuits quiet,
      // dormant, cooldown, and exhausted rounds before touching Core or disk.
      const mayStall = await this.host.readEpoch((epoch) =>
        mayHaveStallCandidate(
          epoch,
          now,
          this.config.stallIdleThresholdMs,
          this.config.stallCooldownMs,
        ),
      );
      if (!mayStall || this.stopped || this.host.isLeaderBusy()) return false;

      // 2. Snapshot Core member liveness/busyness strictly outside store lock.
      const coreMembers = await this.host.listCoreMembers();
      if (this.stopped || this.host.isLeaderBusy()) return false;
      const coreByConcrete = new Map(coreMembers.map((m) => [m.name, m]));

      // 3. Plan candidate under store lock (single streaming pass on pre-alert
      // tick; O(1) zero-disk on escalation) and capture `headSeq`.
      const planned = await this.host.readEpoch(async (epoch) => {
        if (this.stopped || this.host.isLeaderBusy()) return null;
        if (hasBusyActiveMember(epoch.state, coreByConcrete)) return null;
        const verified = await evaluateStallCandidate(
          epoch,
          now,
          this.config.stallIdleThresholdMs,
          this.config.stallCooldownMs,
          coreByConcrete,
        );
        if (verified === null || this.stopped || this.host.isLeaderBusy()) {
          return null;
        }
        return {
          headSeq: epoch.headSeq,
          alert: formatStallAlert(epoch.state, verified),
        };
      });
      if (planned === null || this.stopped || this.host.isLeaderBusy()) {
        return false;
      }

      // 4. Refresh Core worker busyness/liveness strictly outside store lock
      // so a worker woken while async streaming ran aborts the stale alert.
      const freshMembers = await this.host.listCoreMembers();
      if (this.stopped || this.host.isLeaderBusy()) return false;
      const freshByConcrete = new Map(freshMembers.map((m) => [m.name, m]));

      // 5. Synchronous O(1) guard + append inside store lock.
      return await this.host.commitStallAlert((epoch) => {
        if (
          this.stopped ||
          this.host.isLeaderBusy() ||
          !epoch.state.active ||
          epoch.headSeq !== planned.headSeq ||
          hasBusyActiveMember(epoch.state, freshByConcrete)
        ) {
          return null;
        }
        if (planned.alert.targetAlias !== COORDINATOR_ALIAS) {
          const member = getOwn(epoch.state.members, planned.alert.targetAlias);
          if (
            member === undefined ||
            !isActiveWatchdogMember(member, freshByConcrete)
          ) {
            return null;
          }
        }
        const channel =
          getOwn(epoch.state.channels, planned.alert.channel)?.archived ===
          false
            ? planned.alert.channel
            : DEFAULT_CHANNEL;
        return channel === planned.alert.channel
          ? planned.alert
          : { ...planned.alert, channel };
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

function formatStallAlert(
  state: SwarmStateFile,
  verified: StallCandidate,
): StallWatchdogAlert {
  const { seq, channel } = verified.trigger;
  return {
    targetAlias: verified.targetAlias,
    channel:
      getOwn(state.channels, channel)?.archived === false
        ? channel
        : DEFAULT_CHANNEL,
    text: `[stall] @${verified.targetAlias} ${verified.reason} (#${seq} in #${channel}) while all members are idle. Call read_board(since=${seq - 1}, channel="${channel}") to review the context, assign the next step, or post [done] in #main.`,
  };
}

function mayHaveStallCandidate(
  epoch: WatchdogEpochView,
  now: number,
  idleThresholdMs: number,
  cooldownMs: number,
): boolean {
  const { state, lastRealPost, stallsAfterLastReal } = epoch;
  if (!state.active || lastRealPost === null) return false;
  if (now - lastRealPost.ts < idleThresholdMs) return false;
  const firstStall = stallsAfterLastReal[0];
  if (firstStall === undefined) return true;
  return (
    stallsAfterLastReal.length === 1 &&
    !firstStall.mentions.includes(COORDINATOR_ALIAS) &&
    now - firstStall.ts >= cooldownMs
  );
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

async function evaluateStallCandidate(
  epoch: WatchdogEpochView,
  now: number,
  idleThresholdMs: number,
  cooldownMs: number,
  coreByConcrete: ReadonlyMap<string, WatchdogCoreMember> | null,
): Promise<StallCandidate | null> {
  const { state, lastRealPost, stallsAfterLastReal, lastPostByAuthor } = epoch;
  if (!state.active) return null;
  if (lastRealPost === null) return null;
  if (now - lastRealPost.ts < idleThresholdMs) return null;

  // O(1) zero-disk path once the current quiet interval has already alerted.
  const firstStall = stallsAfterLastReal[0];
  if (firstStall !== undefined) {
    if (
      stallsAfterLastReal.length > 1 ||
      firstStall.mentions.includes(COORDINATOR_ALIAS) ||
      now - firstStall.ts < cooldownMs
    ) {
      return null;
    }
    return {
      targetAlias: COORDINATOR_ALIAS,
      trigger: firstStall,
      reason: `needs to follow up after the alert to @${firstStall.mentions[0]}`,
    };
  }

  const liveMembers = Object.values(state.members).filter((m) =>
    isActiveWatchdogMember(m, coreByConcrete),
  );
  const isArchived = (channel: string): boolean => {
    const ch = getOwn(state.channels, channel);
    return ch === undefined || ch.archived;
  };

  // Single streaming pass in O(1) memory: stop immediately on the first
  // Priority-1 unanswered @mention, while retaining only the first Priority-2
  // unread plain post in case no Priority-1 mention exists.
  let priority1: StallCandidate | null = null;
  let priority2: StallCandidate | null = null;

  await epoch.forEachEpochEntry((entry) => {
    if (entry.kind === 'stall' || isArchived(entry.channel)) return;

    // Priority 1: unanswered @mention in an active channel (replies cross channels).
    for (const mentioned of entry.mentions) {
      if ((lastPostByAuthor.get(mentioned)?.seq ?? 0) > entry.seq) continue;
      if (mentioned === COORDINATOR_ALIAS) {
        const cursor = getOwn(state.coordinatorReadSeq, entry.channel) ?? 0;
        priority1 = {
          targetAlias: COORDINATOR_ALIAS,
          trigger: entry,
          reason:
            entry.seq > cursor
              ? 'has an unread mention'
              : 'has an unanswered mention',
        };
        return false;
      }
      const member = getOwn(state.members, mentioned);
      if (
        member !== undefined &&
        isActiveWatchdogMember(member, coreByConcrete)
      ) {
        const cursor = getOwn(member.readSeq, entry.channel) ?? 0;
        priority1 = {
          targetAlias: member.alias,
          trigger: entry,
          reason:
            entry.seq > cursor
              ? 'has an unread mention'
              : 'has an unanswered mention',
        };
        return false;
      }
    }

    // Priority 2: first unread plain post in an active channel.
    if (priority2 !== null || entry.mentions.length > 0) return;
    if (entry.from !== COORDINATOR_ALIAS) {
      const coordCursor = getOwn(state.coordinatorReadSeq, entry.channel) ?? 0;
      if (entry.seq > coordCursor) {
        priority2 = {
          targetAlias: COORDINATOR_ALIAS,
          trigger: entry,
          reason: 'has an unread board post',
        };
        return;
      }
    }
    for (const member of liveMembers) {
      if (entry.from === member.alias) continue;
      if (!member.channels.includes(entry.channel)) continue;
      const cursor = getOwn(member.readSeq, entry.channel) ?? 0;
      if (entry.seq > cursor) {
        priority2 = {
          targetAlias: member.alias,
          trigger: entry,
          reason: 'has an unread board post',
        };
        return;
      }
    }
  });

  if (priority1 !== null) return priority1;
  if (priority2 !== null) return priority2;

  // Priority 3: a round with no outstanding reads or replies still needs closure.
  return {
    targetAlias: COORDINATOR_ALIAS,
    trigger: lastRealPost,
    reason: 'needs to move the swarm forward or close the round',
  };
}

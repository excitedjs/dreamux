import type { JsonValue } from '@excitedjs/dreamux-types';

/** Optional configuration accepted under `plugins[].config` for `swarm`. */
export interface SwarmPluginConfig {
  /** Watchdog polling cadence in milliseconds (default 30_000). */
  readonly stallCheckIntervalMs: number;
  /** Minimum idle duration before raising a `[stall]` alert (default 120_000). */
  readonly stallIdleThresholdMs: number;
  /** Minimum interval before escalating a worker `[stall]` alert to `@coordinator` (default 300_000). */
  readonly stallCooldownMs: number;
}

export const DEFAULT_SWARM_CONFIG: SwarmPluginConfig = Object.freeze({
  stallCheckIntervalMs: 30_000,
  stallIdleThresholdMs: 120_000,
  stallCooldownMs: 300_000,
});

export const DEFAULT_CHANNEL = 'main';
export const COORDINATOR_ALIAS = 'coordinator';

export type SwarmWorkspaceMode = 'inherit' | 'share';

export interface SwarmMemberRecord {
  readonly alias: string;
  readonly concreteName: string;
  readonly addedBy: string;
  readonly workspace: SwarmWorkspaceMode;
  readonly agentRuntime: string;
  readonly channels: readonly string[];
  readonly killed: boolean;
  /** Per-channel last-read board `seq` cursor for this member. */
  readonly readSeq: Record<string, number>;
}

export interface SwarmChannelRecord {
  readonly name: string;
  readonly description: string;
  archived: boolean;
  readonly createdAt: number;
}

export interface SwarmStateFile {
  readonly version: 1;
  active: boolean;
  title: string | null;
  /** Coordinator's per-channel last-read board `seq` cursor. */
  coordinatorReadSeq: Record<string, number>;
  members: Record<string, SwarmMemberRecord>;
  channels: Record<string, SwarmChannelRecord>;
}

export interface SwarmBoardEntry {
  readonly seq: number;
  readonly ts: number;
  readonly from: string;
  readonly channel: string;
  readonly text: string;
  readonly mentions: readonly string[];
  readonly kind?: 'stall';
}

export type SwarmPlanGoal = {
  readonly title: string;
  readonly line?: string;
};

export type SwarmPlanThread = {
  readonly id: string;
  readonly title: string;
  readonly goal?: string;
  readonly tasks: readonly string[];
};

export type SwarmPlanContent = {
  readonly goal: SwarmPlanGoal | null;
  readonly tasks: Readonly<Record<string, string>>;
  readonly threads: readonly SwarmPlanThread[];
};

export type SwarmPlanFile = SwarmPlanContent & {
  readonly version: 1;
  readonly updatedAt: number;
};

export interface SwarmBoardPostedEvent {
  readonly kind: 'board.posted';
  readonly dispatcherId: string;
  readonly teamId: string;
  readonly entry: SwarmBoardEntry;
}

export interface SwarmMemberUpdatedEvent {
  readonly kind: 'member.updated';
  readonly dispatcherId: string;
  readonly teamId: string;
  readonly alias: string;
  readonly concreteName: string;
  readonly killed: boolean;
  readonly agentRuntime: string;
}

export interface SwarmPlanUpdatedEvent {
  readonly kind: 'plan.updated';
  readonly dispatcherId: string;
  readonly teamId: string;
  readonly plan: SwarmPlanFile;
}

export type SwarmEvent =
  SwarmBoardPostedEvent | SwarmMemberUpdatedEvent | SwarmPlanUpdatedEvent;

export interface SwarmEventSubscription {
  unsubscribe(): void;
}

/** Read-only event stream published to other Dreamux plugins via `DreamuxPluginApis['swarm']`. */
export interface SwarmPluginApi {
  subscribe(listener: (event: SwarmEvent) => void): SwarmEventSubscription;
}

export type SwarmCaller =
  | { readonly role: 'coordinator'; readonly alias: typeof COORDINATOR_ALIAS }
  | {
      readonly role: 'worker';
      readonly alias: string;
      readonly concreteName: string;
    };

export type JsonRecord = Readonly<Record<string, JsonValue>>;

/**
 * Expected Swarm domain or input refusal surfaced cleanly to the model as
 * `{ ok: false, message }`. Unexpected IO, corruption, or Core errors remain
 * ordinary exceptions so Core's `McpLeaseRegistry` logs them with stacks.
 */
export class SwarmDomainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SwarmDomainError';
  }
}

/** Prototype-safe own-property lookup for persisted string-keyed records. */
export function getOwn<T>(
  record: Readonly<Record<string, T>>,
  key: string,
): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Prototype-safe own-property existence test for persisted string-keyed records. */
export function hasOwn(record: Readonly<object>, key: string): boolean {
  return Object.hasOwn(record, key);
}

/** Format a Unix epoch ms timestamp as `YYYY-MM-DD HH:MM:SS`. */
export function formatSwarmTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Verify a worker caller still owns its current non-killed concrete identity.
 * Prevents a retired concrete instance from continuing to use a previously
 * issued worker MCP delegate.
 */
export function assertActiveWorkerCaller(
  state: SwarmStateFile,
  caller: SwarmCaller,
): void {
  if (caller.role !== 'worker') return;
  const member = getOwn(state.members, caller.alias);
  if (
    member === undefined ||
    member.killed ||
    member.concreteName !== caller.concreteName
  ) {
    throw new SwarmDomainError(
      `swarm worker instance '${caller.concreteName}' is no longer active for '@${caller.alias}'`,
    );
  }
}

export function canAccessChannel(
  state: SwarmStateFile,
  caller: SwarmCaller,
  channel: string,
): boolean {
  if (caller.role === 'coordinator') return true;
  if (channel === DEFAULT_CHANNEL) return true;
  const member = getOwn(state.members, caller.alias);
  return member !== undefined && member.channels.includes(channel);
}

/**
 * Bounded, zero-copy view of the active Swarm round exposed to
 * {@link StallWatchdog}. Quiet ticks inspect the O(1) head indexes directly
 * without disk IO; only the pre-alert tick streams epoch entries on demand.
 */
export interface WatchdogEpochView {
  readonly state: SwarmStateFile;
  readonly headSeq: number;
  readonly stateVersion: number;
  readonly lastDoneSeq: number;
  readonly lastRealPost: SwarmBoardEntry | null;
  readonly stallsAfterLastReal: readonly SwarmBoardEntry[];
  readonly lastPostByAuthor: ReadonlyMap<
    string,
    { readonly seq: number; readonly ts: number }
  >;
  forEachEpochEntry(
    visitor: (entry: SwarmBoardEntry) => boolean | void,
  ): Promise<void>;
}

export function emitBoardPosted(
  deps: {
    readonly dispatcherId: string;
    readonly teamId: string;
    readonly emit: (event: SwarmEvent) => void;
  },
  entry: SwarmBoardEntry,
): void {
  deps.emit({
    kind: 'board.posted',
    dispatcherId: deps.dispatcherId,
    teamId: deps.teamId,
    entry,
  });
}

declare module '@excitedjs/dreamux-types' {
  interface DreamuxPluginApis {
    swarm: SwarmPluginApi;
  }
}

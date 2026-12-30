import type { JsonValue } from '@excitedjs/dreamux-types';

/** Optional configuration accepted under `plugins[].config` for `swarm`. */
export interface SwarmPluginConfig {
  /** Watchdog polling cadence in milliseconds (default 30_000). */
  readonly stallCheckIntervalMs: number;
  /** Minimum idle duration before raising a `[stall]` alert (default 120_000). */
  readonly stallIdleThresholdMs: number;
  /** Minimum interval between consecutive `[stall]` alerts (default 300_000). */
  readonly stallCooldownMs: number;
}

export const DEFAULT_SWARM_CONFIG: SwarmPluginConfig = Object.freeze({
  stallCheckIntervalMs: 30_000,
  stallIdleThresholdMs: 120_000,
  stallCooldownMs: 300_000,
});

export const DEFAULT_CHANNEL = 'main';
export const COORDINATOR_ALIAS = 'coordinator';
export const UNKNOWN_LEGACY_RUNTIME = 'unknown';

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

declare module '@excitedjs/dreamux-types' {
  interface DreamuxPluginApis {
    swarm: SwarmPluginApi;
  }
}

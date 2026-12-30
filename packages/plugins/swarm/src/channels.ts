import { validateChannelName } from './mentions.js';
import type { SwarmStore } from './store.js';
import {
  COORDINATOR_ALIAS,
  DEFAULT_CHANNEL,
  SwarmDomainError,
  assertActiveWorkerCaller,
  canAccessChannel,
  getOwn,
  hasOwn,
  type JsonRecord,
  type SwarmCaller,
  type SwarmChannelRecord,
  type SwarmStateFile,
} from './types.js';

export function activeTopicChannels(
  state: SwarmStateFile,
  channels: readonly string[],
): string[] {
  return channels.filter(
    (name) =>
      name !== DEFAULT_CHANNEL &&
      getOwn(state.channels, name)?.archived === false,
  );
}

/**
 * Resolve channels for a newly added worker. Always includes the default
 * public channel `#main` so every participant can always see public traffic.
 */
export function resolveAddChannels(
  state: SwarmStateFile,
  caller: SwarmCaller,
  requested?: readonly string[],
): string[] {
  const normalized: string[] = [DEFAULT_CHANNEL];
  const source =
    requested !== undefined && requested.length > 0
      ? requested
      : caller.role === 'worker'
        ? activeTopicChannels(
            state,
            getOwn(state.members, caller.alias)?.channels ?? [],
          )
        : [DEFAULT_CHANNEL];

  for (const raw of source) {
    const chName = validateChannelName(raw);
    const ch = getOwn(state.channels, chName);
    if (ch === undefined) {
      throw new SwarmDomainError(`unknown channel '#${chName}'`);
    }
    if (ch.archived) {
      throw new SwarmDomainError(`channel '#${chName}' is archived`);
    }
    if (caller.role === 'worker' && !canAccessChannel(state, caller, chName)) {
      throw new SwarmDomainError(
        `worker @${caller.alias} cannot add helpers to unsubscribed channel '#${chName}'`,
      );
    }
    if (!normalized.includes(chName)) normalized.push(chName);
  }
  return normalized;
}

export async function manageSwarmChannel(
  store: SwarmStore,
  reservations: ReadonlyMap<string, string | null>,
  caller: SwarmCaller,
  input: {
    readonly op: 'create' | 'list' | 'subscribe' | 'unsubscribe' | 'archive';
    readonly channel?: string | undefined;
    readonly description?: string | undefined;
    readonly member?: string | undefined;
  },
): Promise<JsonRecord> {
  return store.withLock(async () => {
    const state = store.currentState();
    assertActiveWorkerCaller(state, caller);
    if (input.op === 'list') {
      return {
        channels: Object.values(state.channels).map((ch) => ({
          name: ch.name,
          description: ch.description,
          archived: ch.archived,
          subscribers: Object.values(state.members)
            .filter((m) => !m.killed && m.channels.includes(ch.name))
            .map((m) => m.alias),
        })),
      };
    }
    if (input.channel === undefined) {
      throw new SwarmDomainError(
        `channel is required for channel op '${input.op}'`,
      );
    }
    const chName = validateChannelName(input.channel);
    if (input.op === 'create') {
      if (caller.role !== 'coordinator') {
        throw new SwarmDomainError('only the coordinator may create channels');
      }
      if (hasOwn(state.channels, chName)) {
        throw new SwarmDomainError(`channel '#${chName}' already exists`);
      }
      const record: SwarmChannelRecord = {
        name: chName,
        description: input.description?.trim() || `Swarm channel #${chName}`,
        archived: false,
        createdAt: Date.now(),
      };
      state.channels[chName] = record;
      state.coordinatorReadSeq[chName] = 0;
      await store.saveState();
      return { channel: record.name, description: record.description };
    }
    const existing = getOwn(state.channels, chName);
    if (existing === undefined) {
      throw new SwarmDomainError(`unknown channel '#${chName}'`);
    }
    if (input.op === 'archive') {
      if (caller.role !== 'coordinator') {
        throw new SwarmDomainError('only the coordinator may archive channels');
      }
      if (chName === DEFAULT_CHANNEL) {
        throw new SwarmDomainError(
          `default channel '#${DEFAULT_CHANNEL}' cannot be archived`,
        );
      }
      existing.archived = true;
      await store.saveState();
      return { channel: chName, archived: true };
    }
    const targetAlias = input.member ?? caller.alias;
    if (targetAlias === COORDINATOR_ALIAS) {
      throw new SwarmDomainError(
        'coordinator automatically sees every channel',
      );
    }
    const target = getOwn(state.members, targetAlias);
    if (target === undefined || target.killed) {
      throw new SwarmDomainError(`unknown or killed member '@${targetAlias}'`);
    }
    if (reservations.has(targetAlias)) {
      throw new SwarmDomainError(
        `swarm member '@${targetAlias}' has a lifecycle operation in progress`,
      );
    }
    if (
      caller.role === 'worker' &&
      targetAlias !== caller.alias &&
      target.addedBy !== caller.alias
    ) {
      throw new SwarmDomainError(
        `worker @${caller.alias} may only change channel subscriptions for itself or its own helpers`,
      );
    }
    if (input.op === 'subscribe') {
      if (existing.archived) {
        throw new SwarmDomainError(`channel '#${chName}' is archived`);
      }
      if (target.channels.includes(chName)) {
        return { member: targetAlias, channels: target.channels };
      }
      const channels = [...target.channels, chName];
      state.members[targetAlias] = {
        ...target,
        channels,
        readSeq: { ...target.readSeq, [chName]: store.latestSeq() },
      };
      await store.saveState();
      return { member: targetAlias, channels };
    }
    if (chName === DEFAULT_CHANNEL) {
      throw new SwarmDomainError(
        `cannot unsubscribe from public default channel '#${DEFAULT_CHANNEL}'`,
      );
    }
    const channels = target.channels.filter((channel) => channel !== chName);
    const readSeq = { ...target.readSeq };
    delete readSeq[chName];
    state.members[targetAlias] = { ...target, channels, readSeq };
    await store.saveState();
    return { member: targetAlias, channels };
  });
}

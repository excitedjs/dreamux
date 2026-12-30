import type { Team } from '@excitedjs/dreamux-types';

import { resolveMentions, validateChannelName } from './mentions.js';
import type { SwarmStore } from './store.js';
import {
  COORDINATOR_ALIAS,
  DEFAULT_CHANNEL,
  type JsonRecord,
  type SwarmBoardEntry,
  type SwarmCaller,
  type SwarmChannelRecord,
  type SwarmEvent,
  type SwarmPlanContent,
  type SwarmStateFile,
} from './types.js';

export interface SwarmRosterMemberRow {
  readonly name: string;
  readonly role: 'coordinator' | 'worker';
  readonly state: 'waiting' | 'working' | 'stopped' | 'killed';
  readonly killed: boolean;
  readonly last_read_seq: number;
  readonly read_seq: Readonly<Record<string, number>>;
  readonly last_post_seq: number | null;
  readonly last_post_time: string | null;
  readonly channels: readonly string[];
  readonly concrete_name?: string;
  readonly added_by?: string;
  readonly agent_runtime?: string;
  readonly workspace?: string;
  readonly workspace_path?: string | null;
  readonly branch?: string | null;
}

export interface SwarmStatusSnapshot {
  readonly head: number;
  readonly members: readonly SwarmRosterMemberRow[];
  readonly payload: JsonRecord;
}

export interface SwarmBoardContext {
  readonly dispatcherId: string;
  readonly team: Team;
  readonly store: SwarmStore;
  readonly emit: (event: SwarmEvent) => void;
  readonly getStatusSnapshot: (
    caller: SwarmCaller,
  ) => Promise<SwarmStatusSnapshot>;
  readonly isStopped: () => boolean;
  readonly isAliasBusy: (alias: string) => boolean;
  readonly isWorkerToolsAccepted: (concreteName: string) => boolean;
}

/** Format a Unix epoch ms timestamp as `YYYY-MM-DD HH:MM:SS`. */
export function formatSwarmTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Verify a worker caller still owns its current non-killed concrete identity.
 * Prevents a retired concrete instance from continuing to use a
 * previously issued worker MCP delegate.
 */
export function assertActiveWorkerCaller(
  state: SwarmStateFile,
  caller: SwarmCaller,
): void {
  if (caller.role !== 'worker') return;
  const member = state.members[caller.alias];
  if (
    member === undefined ||
    member.killed ||
    member.concreteName !== caller.concreteName
  ) {
    throw new Error(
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
  const member = state.members[caller.alias];
  return member !== undefined && member.channels.includes(channel);
}

function seesEntry(
  state: SwarmStateFile,
  caller: SwarmCaller,
  entry: SwarmBoardEntry,
): boolean {
  return (
    canAccessChannel(state, caller, entry.channel) ||
    entry.from === caller.alias ||
    entry.mentions.includes(caller.alias)
  );
}

function readCursors(
  state: SwarmStateFile,
  caller: SwarmCaller,
): Record<string, number> {
  return caller.role === 'coordinator'
    ? state.coordinatorReadSeq
    : state.members[caller.alias]!.readSeq;
}

/** A cursor only covers the consecutive observed entries in its channel. */
export async function advanceReadCursors(
  store: SwarmStore,
  caller: SwarmCaller,
  observed: readonly SwarmBoardEntry[],
): Promise<void> {
  const state = store.currentState();
  const cursors = readCursors(state, caller);
  const observedSeqs = new Set(observed.map((entry) => entry.seq));
  const openChannels = new Set(
    observed
      .filter(
        (entry) =>
          canAccessChannel(state, caller, entry.channel) &&
          entry.seq > (cursors[entry.channel] ?? 0),
      )
      .map((entry) => entry.channel),
  );
  if (openChannels.size === 0) return;

  const lastObserved = observed.at(-1)!.seq;
  let updated = false;
  for (const entry of store.currentBoard()) {
    if (entry.seq > lastObserved || openChannels.size === 0) break;
    if (
      !openChannels.has(entry.channel) ||
      entry.seq <= (cursors[entry.channel] ?? 0)
    )
      continue;
    if (observedSeqs.has(entry.seq)) {
      cursors[entry.channel] = entry.seq;
      updated = true;
    } else {
      openChannels.delete(entry.channel);
    }
  }
  if (updated) await store.saveState();
}

export function activeTopicChannels(
  state: SwarmStateFile,
  channels: readonly string[],
): string[] {
  return channels.filter(
    (name) =>
      name !== DEFAULT_CHANNEL && state.channels[name]?.archived === false,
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
            state.members[caller.alias]?.channels ?? [],
          )
        : [DEFAULT_CHANNEL];

  for (const raw of source) {
    const chName = validateChannelName(raw);
    const ch = state.channels[chName];
    if (ch === undefined) throw new Error(`unknown channel '#${chName}'`);
    if (ch.archived) throw new Error(`channel '#${chName}' is archived`);
    if (caller.role === 'worker' && !canAccessChannel(state, caller, chName)) {
      throw new Error(
        `worker @${caller.alias} cannot add helpers to unsubscribed channel '#${chName}'`,
      );
    }
    if (!normalized.includes(chName)) normalized.push(chName);
  }
  return normalized;
}

export async function manageSwarmChannel(
  ctx: SwarmBoardContext,
  caller: SwarmCaller,
  input: {
    readonly op: 'create' | 'list' | 'subscribe' | 'unsubscribe' | 'archive';
    readonly channel?: string | undefined;
    readonly description?: string | undefined;
    readonly member?: string | undefined;
  },
): Promise<JsonRecord> {
  return ctx.store.withLock(async () => {
    const state = ctx.store.currentState();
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
      throw new Error(`channel is required for channel op '${input.op}'`);
    }
    const chName = validateChannelName(input.channel);
    if (input.op === 'create') {
      if (caller.role !== 'coordinator') {
        throw new Error('only the coordinator may create channels');
      }
      if (state.channels[chName] !== undefined) {
        throw new Error(`channel '#${chName}' already exists`);
      }
      const record: SwarmChannelRecord = {
        name: chName,
        description: input.description?.trim() || `Swarm channel #${chName}`,
        archived: false,
        createdAt: Date.now(),
      };
      state.channels[chName] = record;
      state.coordinatorReadSeq[chName] = 0;
      await ctx.store.saveState();
      return { channel: record.name, description: record.description };
    }
    const existing = state.channels[chName];
    if (existing === undefined) {
      throw new Error(`unknown channel '#${chName}'`);
    }
    if (input.op === 'archive') {
      if (caller.role !== 'coordinator') {
        throw new Error('only the coordinator may archive channels');
      }
      if (chName === DEFAULT_CHANNEL) {
        throw new Error(
          `default channel '#${DEFAULT_CHANNEL}' cannot be archived`,
        );
      }
      existing.archived = true;
      await ctx.store.saveState();
      return { channel: chName, archived: true };
    }
    const targetAlias = input.member ?? caller.alias;
    if (targetAlias === COORDINATOR_ALIAS) {
      throw new Error('coordinator automatically sees every channel');
    }
    const target = state.members[targetAlias];
    if (target === undefined || target.killed) {
      throw new Error(`unknown or killed member '@${targetAlias}'`);
    }
    if (ctx.isAliasBusy(targetAlias)) {
      throw new Error(
        `swarm member '@${targetAlias}' has a lifecycle operation in progress`,
      );
    }
    if (
      caller.role === 'worker' &&
      targetAlias !== caller.alias &&
      target.addedBy !== caller.alias
    ) {
      throw new Error(
        `worker @${caller.alias} may only change channel subscriptions for itself or its own helpers`,
      );
    }
    if (input.op === 'subscribe') {
      if (existing.archived) {
        throw new Error(`channel '#${chName}' is archived`);
      }
      if (target.channels.includes(chName)) {
        return { member: targetAlias, channels: target.channels };
      }
      const channels = [...target.channels, chName];
      state.members[targetAlias] = {
        ...target,
        channels,
        readSeq: { ...target.readSeq, [chName]: ctx.store.latestSeq() },
      };
      await ctx.store.saveState();
      return { member: targetAlias, channels };
    }
    if (chName === DEFAULT_CHANNEL) {
      throw new Error(
        `cannot unsubscribe from public default channel '#${DEFAULT_CHANNEL}'`,
      );
    }
    const channels = target.channels.filter((channel) => channel !== chName);
    const readSeq = { ...target.readSeq };
    delete readSeq[chName];
    state.members[targetAlias] = { ...target, channels, readSeq };
    await ctx.store.saveState();
    return { member: targetAlias, channels };
  });
}

export async function manageSwarmPlan(
  ctx: SwarmBoardContext,
  content?: SwarmPlanContent,
): Promise<JsonRecord> {
  const plan = await ctx.store.withLock(async () =>
    content === undefined
      ? ctx.store.currentPlan()
      : ctx.store.savePlan(content),
  );
  if (content !== undefined) {
    ctx.emit({
      kind: 'plan.updated',
      dispatcherId: ctx.dispatcherId,
      teamId: ctx.team.id,
      plan,
    });
  }
  return plan;
}

export async function postSwarmMessage(
  ctx: SwarmBoardContext,
  caller: SwarmCaller,
  input: {
    readonly text: string;
    readonly channel?: string | undefined;
  },
): Promise<JsonRecord> {
  const text = input.text.trim();
  if (text === '') throw new Error('text must be a non-empty string');
  const explicitChannel =
    input.channel !== undefined ? validateChannelName(input.channel) : null;

  const prepared = await ctx.store.withLock(async () => {
    const state = ctx.store.currentState();
    assertActiveWorkerCaller(state, caller);
    const channel =
      explicitChannel ??
      (caller.role === 'worker'
        ? (activeTopicChannels(
            state,
            state.members[caller.alias]?.channels ?? [],
          )[0] ?? DEFAULT_CHANNEL)
        : DEFAULT_CHANNEL);
    const ch = state.channels[channel];
    if (ch === undefined) throw new Error(`unknown channel '#${channel}'`);
    if (ch.archived) throw new Error(`channel '#${channel}' is archived`);
    if (caller.role === 'worker' && !canAccessChannel(state, caller, channel)) {
      throw new Error(
        `worker @${caller.alias} is not subscribed to '#${channel}'`,
      );
    }
    const resolution = resolveMentions(state, caller.alias, text);
    const entry = await ctx.store.appendBoard({
      from: caller.alias,
      channel,
      text,
      mentions: resolution.recipients,
    });
    await advanceReadCursors(ctx.store, caller, [entry]);
    return {
      channel,
      entry,
      warnings: resolution.warnings,
    };
  });

  ctx.emit({
    kind: 'board.posted',
    dispatcherId: ctx.dispatcherId,
    teamId: ctx.team.id,
    entry: prepared.entry,
  });

  const { delivered, warnings } = await deliverDoorbells(ctx, {
    entry: prepared.entry,
    initialWarnings: prepared.warnings,
  });

  return {
    seq: prepared.entry.seq,
    channel: prepared.channel,
    woke: delivered,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

const MAX_DOORBELL_BODY_CHARS = 4_000;

/**
 * Evaluate the stall candidate and append one deterministic `[stall]` board
 * entry inside a single store lock, then emit and wake strictly the single
 * chosen target outside the lock.
 */
export async function commitWatchdogStallAlert(
  ctx: SwarmBoardContext,
  evaluate: (
    state: SwarmStateFile,
    board: readonly SwarmBoardEntry[],
  ) => {
    readonly targetAlias: string;
    readonly channel: string;
    readonly text: string;
  } | null,
): Promise<boolean> {
  if (ctx.isStopped()) return false;
  const committed = await ctx.store.withLock(async () => {
    if (ctx.isStopped()) return null;
    const alert = evaluate(ctx.store.currentState(), ctx.store.currentBoard());
    if (alert === null) return null;
    const entry = await ctx.store.appendBoard({
      from: 'watchdog',
      channel: alert.channel,
      text: alert.text,
      mentions: [alert.targetAlias],
      kind: 'stall',
    });
    return entry;
  });
  if (committed === null || ctx.isStopped()) return false;

  ctx.emit({
    kind: 'board.posted',
    dispatcherId: ctx.dispatcherId,
    teamId: ctx.team.id,
    entry: committed,
  });

  await deliverDoorbells(ctx, {
    entry: committed,
    initialWarnings: [],
  });
  return true;
}

function formatDoorbellPost(entry: SwarmBoardEntry): string {
  return `[swarm] #${entry.seq} (#${entry.channel}) @${entry.from} (${formatSwarmTime(entry.ts)})\n${entry.text}`;
}

async function deliverDoorbells(
  ctx: SwarmBoardContext,
  {
    entry,
    initialWarnings,
  }: {
    readonly entry: SwarmBoardEntry;
    readonly initialWarnings: readonly string[];
  },
): Promise<{ delivered: string[]; warnings: string[] }> {
  const delivered: string[] = [];
  const warnings: string[] = [...initialWarnings];

  for (const alias of entry.mentions) {
    if (ctx.isStopped()) break;
    try {
      const prepared = await ctx.store.withLock(async () => {
        const state = ctx.store.currentState();
        const member = state.members[alias];
        let caller: SwarmCaller;
        if (alias === COORDINATOR_ALIAS) {
          caller = { role: 'coordinator', alias };
        } else {
          if (member === undefined || member.killed) return null;
          caller = { role: 'worker', alias, concreteName: member.concreteName };
        }
        const tracksChannel = canAccessChannel(state, caller, entry.channel);
        const prev = tracksChannel
          ? (readCursors(state, caller)[entry.channel] ?? 0)
          : 0;
        const unread = tracksChannel
          ? ctx.store
              .currentBoard()
              .filter(
                (post) =>
                  post.seq > prev &&
                  post.seq <= entry.seq &&
                  post.channel === entry.channel &&
                  (post.seq === entry.seq ||
                    (post.from !== alias && post.kind !== 'stall')),
              )
          : [];
        const current = formatDoorbellPost(entry);
        const observed = unread.length > 0 ? unread : [entry];
        let combined = '';
        for (const post of observed) {
          const formatted = post === entry ? current : formatDoorbellPost(post);
          combined =
            combined === '' ? formatted : `${combined}\n\n${formatted}`;
          if (combined.length > MAX_DOORBELL_BODY_CHARS) break;
        }
        if (combined.length <= MAX_DOORBELL_BODY_CHARS) {
          return {
            caller,
            text: combined,
            observed: tracksChannel ? observed : [],
          };
        }
        const hint =
          observed.length === 1
            ? `Call read_board(seqs=[${entry.seq}]) for full text.`
            : `Call read_board(since=${prev}, channel="${entry.channel}") for the unread range.`;
        const suffix = `\n\n${hint}`;
        const limit = MAX_DOORBELL_BODY_CHARS - suffix.length;
        const body =
          current.length > limit
            ? `${current.slice(0, limit - 3)}...`
            : current;
        return { caller, text: body + suffix, observed: [] };
      });
      if (prepared === null || ctx.isStopped()) continue;

      const { caller, text, observed } = prepared;
      const input = {
        text,
        attrs: { from: entry.from, swarm_seq: String(entry.seq) },
        sourceId: `swarm-board:${ctx.team.id}:${entry.seq}:${alias}`,
      };
      const res =
        caller.role === 'coordinator'
          ? await ctx.team.submitLeader(input)
          : await ctx.team.members.send(caller.concreteName, {
              ...input,
              activeOnly: true,
            });
      if (res.status !== 'submitted') {
        if (res.status !== 'duplicate') {
          warnings.push(
            `could not wake @${alias} (${res.status}${res.error ? `: ${res.error}` : ''})`,
          );
        }
        continue;
      }
      if (
        caller.role === 'worker' &&
        !ctx.isWorkerToolsAccepted(caller.concreteName)
      ) {
        warnings.push(
          `worker @${alias} launched without accepted Swarm MCP tools (check for conflicting 'swarm' MCP server plugin)`,
        );
        continue;
      }
      delivered.push(alias);
      if (observed.length === 0 || ctx.isStopped()) continue;
      await ctx.store.withLock(async () => {
        const current = ctx.store.currentState().members[alias];
        if (
          caller.role === 'worker' &&
          (current?.concreteName !== caller.concreteName || current.killed)
        )
          return;
        await advanceReadCursors(ctx.store, caller, observed);
      });
    } catch (error) {
      warnings.push(
        `failed to wake @${alias}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { delivered, warnings };
}

export async function readSwarmBoard(
  ctx: SwarmBoardContext,
  caller: SwarmCaller,
  input: {
    readonly since?: number | undefined;
    readonly limit?: number | undefined;
    readonly seqs?: readonly number[] | undefined;
    readonly channel?: string | undefined;
    readonly status?: boolean | undefined;
  },
): Promise<{ readonly structured: JsonRecord; readonly text?: string }> {
  if (input.status === true) {
    const snapshot = await ctx.getStatusSnapshot(caller);
    const table = formatStatusTable(snapshot.head, snapshot.members);
    return {
      structured: {
        head: snapshot.head,
        members: snapshot.payload['members']!,
      },
      text: table,
    };
  }

  const readAllChannels = input.channel === '*';
  const channelFilter =
    input.channel !== undefined && !readAllChannels
      ? validateChannelName(input.channel)
      : undefined;
  const entriesResult = await ctx.store.withLock(async () => {
    const state = ctx.store.currentState();
    assertActiveWorkerCaller(state, caller);
    if (
      channelFilter !== undefined &&
      state.channels[channelFilter] === undefined
    ) {
      throw new Error(`unknown channel '#${channelFilter}'`);
    }

    let filtered: SwarmBoardEntry[];
    if (input.seqs !== undefined) {
      const wanted = new Set(input.seqs);
      filtered = ctx.store
        .currentBoard()
        .filter((entry) => wanted.has(entry.seq));
    } else {
      filtered = ctx.store.currentBoard().filter((entry) => {
        if (readAllChannels) return true;
        if (channelFilter !== undefined) return entry.channel === channelFilter;
        return seesEntry(state, caller, entry);
      });
      const limit = Math.min(Math.max(input.limit ?? 20, 1), 200);
      if (input.since !== undefined) {
        filtered = filtered.filter((entry) => entry.seq > input.since!);
        if (filtered.length > limit) {
          filtered = filtered.slice(0, limit);
        }
      } else if (filtered.length > limit) {
        filtered = filtered.slice(filtered.length - limit);
      }
    }

    await advanceReadCursors(ctx.store, caller, filtered);
    return {
      head: ctx.store.latestSeq(),
      messages: filtered.map((e) => formatBoardEntry(e)),
    };
  });

  return {
    structured: {
      messages: entriesResult.messages,
      head: entriesResult.head,
    },
  };
}

function formatStatusTable(
  head: number,
  members: readonly SwarmRosterMemberRow[],
): string {
  const lines = [
    `head: #${head}`,
    '| member | state | read | last post | channels |',
    '|---|---|---|---|---|',
  ];
  for (const m of members) {
    const readCol = `#${m.last_read_seq}`;
    const lastPostCol = m.last_post_seq !== null ? `#${m.last_post_seq}` : '-';
    const channelsCol =
      m.role === 'coordinator'
        ? '*'
        : m.channels.map((ch) => `#${ch}`).join(', ');
    lines.push(
      `| ${m.name} | ${m.state} | ${readCol} | ${lastPostCol} | ${channelsCol} |`,
    );
  }
  return lines.join('\n');
}

function formatBoardEntry(entry: SwarmBoardEntry): JsonRecord {
  return {
    seq: entry.seq,
    agent: entry.from,
    channel: entry.channel,
    text: entry.text,
    time: formatSwarmTime(entry.ts),
    mentions: [...entry.mentions],
    ...(entry.kind !== undefined ? { kind: entry.kind } : {}),
  };
}

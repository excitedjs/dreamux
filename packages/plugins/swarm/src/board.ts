import type { Team } from '@excitedjs/dreamux-types';

import {
  isMemberCollaborating,
  resolveMentions,
  validateChannelName,
} from './mentions.js';
import type { SwarmStore } from './store.js';
import {
  COORDINATOR_ALIAS,
  DEFAULT_CHANNEL,
  type JsonRecord,
  type SwarmBoardEntry,
  type SwarmCaller,
  type SwarmChannelRecord,
  type SwarmEvent,
  type SwarmPlanFile,
  type SwarmPlanTask,
  type SwarmPlanThread,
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
  readonly group?: string | null;
  readonly model?: string | null;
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
  readonly getStatusSnapshot: () => Promise<SwarmStatusSnapshot>;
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
 * Prevents a retired or replaced concrete instance from continuing to use a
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
    !isMemberCollaborating(state, member) ||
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
  if (caller.role === 'coordinator' || caller.role === 'system') return true;
  if (channel === DEFAULT_CHANNEL) return true;
  const member = state.members[caller.alias];
  return member !== undefined && member.channels.includes(channel);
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
        ? (state.members[caller.alias]?.channels ?? [DEFAULT_CHANNEL])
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
      if (!target.channels.includes(chName)) {
        target.channels.push(chName);
        target.readSeq[chName] ??= 0;
        await ctx.store.saveState();
      }
      return { member: targetAlias, channels: [...target.channels] };
    }
    if (chName === DEFAULT_CHANNEL) {
      throw new Error(
        `cannot unsubscribe from public default channel '#${DEFAULT_CHANNEL}'`,
      );
    }
    target.channels = target.channels.filter((c) => c !== chName);
    await ctx.store.saveState();
    return { member: targetAlias, channels: [...target.channels] };
  });
}

export async function manageSwarmPlan(
  ctx: SwarmBoardContext,
  caller: SwarmCaller,
  input: {
    readonly op:
      'get' | 'set_goal' | 'upsert_task' | 'remove_task' | 'upsert_thread';
    readonly goal?: string | undefined;
    readonly task?: SwarmPlanTask | undefined;
    readonly taskId?: string | undefined;
    readonly thread?: SwarmPlanThread | undefined;
  },
): Promise<JsonRecord> {
  if (input.op !== 'get' && caller.role !== 'coordinator') {
    throw new Error('only the coordinator may mutate the swarm plan');
  }
  const plan: SwarmPlanFile = await ctx.store.withLock(async () => {
    const current = ctx.store.currentPlan();
    if (input.op === 'get') return structuredClone(current);
    if (input.op === 'set_goal') {
      current.goal = input.goal?.trim() || null;
    } else if (input.op === 'upsert_task') {
      if (input.task === undefined) throw new Error('task is required');
      const idx = current.tasks.findIndex((t) => t.id === input.task!.id);
      if (idx >= 0) current.tasks[idx] = input.task;
      else current.tasks.push(input.task);
    } else if (input.op === 'remove_task') {
      if (input.taskId === undefined) throw new Error('task_id is required');
      current.tasks = current.tasks.filter((t) => t.id !== input.taskId);
    } else if (input.op === 'upsert_thread') {
      if (input.thread === undefined) throw new Error('thread is required');
      const idx = current.threads.findIndex((t) => t.id === input.thread!.id);
      if (idx >= 0) current.threads[idx] = input.thread;
      else current.threads.push(input.thread);
    }
    await ctx.store.savePlan();
    return structuredClone(current);
  });

  if (input.op !== 'get') {
    ctx.emit({
      kind: 'plan.updated',
      dispatcherId: ctx.dispatcherId,
      teamId: ctx.team.id,
      plan,
    });
  }
  return formatPlan(plan);
}

export function formatPlan(plan: SwarmPlanFile): JsonRecord {
  return {
    goal: plan.goal,
    tasks: plan.tasks.map((t) => ({
      id: t.id,
      title: t.title,
      owner: t.owner,
      status: t.status,
      ...(t.notes !== undefined ? { notes: t.notes } : {}),
    })),
    threads: plan.threads.map((th) => ({
      id: th.id,
      title: th.title,
      channel: th.channel,
      status: th.status,
    })),
    updated_at: plan.updatedAt,
  };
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
        ? (state.members[caller.alias]?.channels.find(
            (c) => c !== DEFAULT_CHANNEL && !state.channels[c]?.archived,
          ) ?? DEFAULT_CHANNEL)
        : DEFAULT_CHANNEL);
    const ch = state.channels[channel];
    if (ch === undefined) throw new Error(`unknown channel '#${channel}'`);
    if (ch.archived) throw new Error(`channel '#${channel}' is archived`);
    if (caller.role === 'worker' && !canAccessChannel(state, caller, channel)) {
      throw new Error(
        `worker @${caller.alias} is not subscribed to '#${channel}'`,
      );
    }
    const resolution = resolveMentions(state, caller.alias, channel, text);
    const entry = await ctx.store.appendBoard({
      from: caller.alias,
      channel,
      text,
      mentions: resolution.recipients,
    });
    if (caller.role === 'coordinator') {
      state.coordinatorReadSeq[channel] = entry.seq;
    } else if (caller.role === 'worker') {
      const sender = state.members[caller.alias];
      if (sender !== undefined) sender.readSeq[channel] = entry.seq;
    }
    await ctx.store.saveState();
    return {
      channel,
      entry,
      warnings: resolution.warnings,
      recipientAliases: [...resolution.recipients],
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
    fromAlias: caller.alias,
    channel: prepared.channel,
    text,
    recipientAliases: prepared.recipientAliases,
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
    return { entry, targetAlias: alert.targetAlias };
  });
  if (committed === null || ctx.isStopped()) return false;

  ctx.emit({
    kind: 'board.posted',
    dispatcherId: ctx.dispatcherId,
    teamId: ctx.team.id,
    entry: committed.entry,
  });

  await deliverDoorbells(ctx, {
    entry: committed.entry,
    fromAlias: 'watchdog',
    channel: committed.entry.channel,
    text: committed.entry.text,
    recipientAliases: [committed.targetAlias],
    initialWarnings: [],
  });
  return true;
}

async function deliverDoorbells(
  ctx: SwarmBoardContext,
  input: {
    readonly entry: SwarmBoardEntry;
    readonly fromAlias: string;
    readonly channel: string;
    readonly text: string;
    readonly recipientAliases: readonly string[];
    readonly initialWarnings: readonly string[];
  },
): Promise<{ delivered: string[]; warnings: string[] }> {
  const delivered: string[] = [];
  const warnings: string[] = [...input.initialWarnings];
  const truncated = input.text.length > MAX_DOORBELL_BODY_CHARS;
  const body = truncated
    ? `${input.text.slice(0, MAX_DOORBELL_BODY_CHARS)}...`
    : input.text;
  const header = `[swarm] #${input.entry.seq} (#${input.channel}) @${input.fromAlias} (${formatSwarmTime(input.entry.ts)})`;
  const doorbell = truncated
    ? `${header}\n${body}\n\nCall read_board(seqs=[${input.entry.seq}]) for full text.`
    : `${header}\n${body}`;

  for (const alias of input.recipientAliases) {
    if (ctx.isStopped()) break;
    try {
      if (alias === COORDINATOR_ALIAS) {
        const res = await ctx.team.submitLeader({
          text: doorbell,
          attrs: {
            from: input.fromAlias,
            swarm_seq: String(input.entry.seq),
          },
          sourceId: `swarm-board:${ctx.team.id}:${input.entry.seq}:coordinator`,
        });
        if (res.status === 'submitted') {
          delivered.push(COORDINATOR_ALIAS);
        } else if (res.status !== 'duplicate') {
          warnings.push(
            `could not wake @coordinator (${res.status}${res.error ? `: ${res.error}` : ''})`,
          );
        }
        continue;
      }

      // Re-verify live collaborating status and concreteName right before
      // sending so a concurrent kill or model-switch is respected. Mentions
      // cross channels so channel subscription is not gated here.
      const resolvedConcrete = await ctx.store.withStateLock(async () => {
        const state = ctx.store.currentState();
        const member = state.members[alias];
        if (member === undefined || !isMemberCollaborating(state, member)) {
          return null;
        }
        return member.concreteName;
      });
      if (resolvedConcrete === null) continue;

      const res = await ctx.team.members.send(resolvedConcrete, {
        text: doorbell,
        attrs: { from: input.fromAlias, swarm_seq: String(input.entry.seq) },
        sourceId: `swarm-board:${ctx.team.id}:${input.entry.seq}:${alias}`,
        activeOnly: true,
      });
      if (res.status === 'submitted') {
        if (!ctx.isWorkerToolsAccepted(resolvedConcrete)) {
          warnings.push(
            `worker @${alias} launched without accepted Swarm MCP tools (check for conflicting 'swarm' MCP server plugin)`,
          );
        } else {
          delivered.push(alias);
        }
      } else if (res.status !== 'duplicate') {
        warnings.push(
          `could not wake @${alias} (${res.status}${res.error ? `: ${res.error}` : ''})`,
        );
      }
    } catch (error) {
      warnings.push(
        `failed to wake @${alias}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // Advance read cursors for cleanly delivered full-body regular posts so woken
  // agents do not spend an extra turn calling `read_board` for the same post.
  if (
    !truncated &&
    input.entry.kind !== 'stall' &&
    delivered.length > 0 &&
    !ctx.isStopped()
  ) {
    await ctx.store.withStateLock(async () => {
      const state = ctx.store.currentState();
      let updated = false;
      for (const alias of delivered) {
        if (alias === COORDINATOR_ALIAS) {
          const prev = state.coordinatorReadSeq[input.channel] ?? 0;
          if (input.entry.seq > prev) {
            state.coordinatorReadSeq[input.channel] = input.entry.seq;
            updated = true;
          }
        } else {
          const member = state.members[alias];
          if (member !== undefined) {
            const prev = member.readSeq[input.channel] ?? 0;
            if (input.entry.seq > prev) {
              member.readSeq[input.channel] = input.entry.seq;
              updated = true;
            }
          }
        }
      }
      if (updated) await ctx.store.saveState();
    });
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
    await ctx.store.withStateLock(async () => {
      assertActiveWorkerCaller(ctx.store.currentState(), caller);
    });
    const snapshot = await ctx.getStatusSnapshot();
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
      const allowedChannels =
        readAllChannels ||
        channelFilter !== undefined ||
        caller.role === 'coordinator' ||
        caller.role === 'system'
          ? null
          : new Set([
              DEFAULT_CHANNEL,
              ...(state.members[caller.alias]?.channels ?? []),
            ]);
      filtered = ctx.store.currentBoard().filter((entry) => {
        if (allowedChannels !== null && !allowedChannels.has(entry.channel)) {
          return false;
        }
        if (channelFilter !== undefined && entry.channel !== channelFilter) {
          return false;
        }
        return true;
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

    let cursorUpdated = false;
    for (const entry of filtered) {
      if (caller.role === 'coordinator') {
        const prev = state.coordinatorReadSeq[entry.channel] ?? 0;
        if (entry.seq > prev) {
          state.coordinatorReadSeq[entry.channel] = entry.seq;
          cursorUpdated = true;
        }
      } else if (caller.role === 'worker') {
        const member = state.members[caller.alias];
        if (member !== undefined) {
          const prev = member.readSeq[entry.channel] ?? 0;
          if (entry.seq > prev) {
            member.readSeq[entry.channel] = entry.seq;
            cursorUpdated = true;
          }
        }
      }
    }
    if (cursorUpdated) await ctx.store.saveState();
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

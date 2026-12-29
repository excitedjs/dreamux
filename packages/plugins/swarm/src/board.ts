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

export interface SwarmBoardContext {
  readonly dispatcherId: string;
  readonly team: Team;
  readonly store: SwarmStore;
  readonly emit: (event: SwarmEvent) => void;
  readonly getStatus: () => Promise<JsonRecord>;
  readonly isStopped: () => boolean;
  readonly isAliasBusy: (alias: string) => boolean;
  readonly isWorkerToolsAccepted: (concreteName: string) => boolean;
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
  const channel =
    input.channel !== undefined
      ? validateChannelName(input.channel)
      : DEFAULT_CHANNEL;

  const prepared = await ctx.store.withLock(async () => {
    const state = ctx.store.currentState();
    assertActiveWorkerCaller(state, caller);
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
    channel,
    text,
    recipientAliases: prepared.recipientAliases,
    initialWarnings: prepared.warnings,
  });

  return {
    seq: prepared.entry.seq,
    channel,
    woke: delivered,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * Post one deterministic `[stall]` alert and wake strictly the single chosen
 * target without re-parsing text mentions.
 */
export async function postWatchdogStallAlert(
  ctx: SwarmBoardContext,
  input: {
    readonly targetAlias: string;
    readonly channel: string;
    readonly text: string;
  },
): Promise<void> {
  if (ctx.isStopped()) return;
  const entry = await ctx.store.withLock(async () => {
    if (ctx.isStopped()) return null;
    const state = ctx.store.currentState();
    if (!state.active) return null;
    const chRecord = state.channels[input.channel];
    if (chRecord === undefined || chRecord.archived) return null;
    if (input.targetAlias !== COORDINATOR_ALIAS) {
      const target = state.members[input.targetAlias];
      if (
        target === undefined ||
        !isMemberCollaborating(state, target) ||
        !target.channels.includes(chRecord.name)
      ) {
        return null;
      }
    }
    return ctx.store.appendBoard({
      from: 'watchdog',
      channel: chRecord.name,
      text: input.text,
      mentions: [input.targetAlias],
      kind: 'stall',
    });
  });
  if (entry === null || ctx.isStopped()) return;

  ctx.emit({
    kind: 'board.posted',
    dispatcherId: ctx.dispatcherId,
    teamId: ctx.team.id,
    entry,
  });

  await deliverDoorbells(ctx, {
    entry,
    fromAlias: 'watchdog',
    channel: entry.channel,
    text: input.text,
    recipientAliases: [input.targetAlias],
    initialWarnings: [],
  });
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
  const preview =
    input.text.length > 240 ? `${input.text.slice(0, 240)}...` : input.text;
  const doorbell = `[Swarm board #${input.entry.seq} in #${input.channel} from @${input.fromAlias}] ${preview}\nCall read_board(since=${Math.max(0, input.entry.seq - 1)}, channel="${input.channel}") to inspect full context.`;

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

      // Re-verify live collaborating status, subscription, and concreteName right
      // before sending so a concurrent kill/unsubscribe/model-switch is respected.
      const resolvedConcrete = await ctx.store.withStateLock(async () => {
        const state = ctx.store.currentState();
        const member = state.members[alias];
        if (member === undefined || !isMemberCollaborating(state, member)) {
          return null;
        }
        if (!member.channels.includes(input.channel)) return null;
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
): Promise<JsonRecord> {
  const channelFilter =
    input.channel !== undefined
      ? validateChannelName(input.channel)
      : undefined;
  const entriesResult = await ctx.store.withLock(async () => {
    const state = ctx.store.currentState();
    assertActiveWorkerCaller(state, caller);
    if (channelFilter !== undefined) {
      if (state.channels[channelFilter] === undefined) {
        throw new Error(`unknown channel '#${channelFilter}'`);
      }
      if (!canAccessChannel(state, caller, channelFilter)) {
        throw new Error(
          `worker @${caller.alias} is not subscribed to '#${channelFilter}'`,
        );
      }
    }
    const allowedChannels =
      caller.role === 'coordinator' || caller.role === 'system'
        ? null
        : new Set([
            DEFAULT_CHANNEL,
            ...(state.members[caller.alias]?.channels ?? []),
          ]);
    let filtered = ctx.store.currentBoard().filter((entry) => {
      if (allowedChannels !== null && !allowedChannels.has(entry.channel)) {
        return false;
      }
      if (channelFilter !== undefined && entry.channel !== channelFilter) {
        return false;
      }
      return true;
    });
    if (input.seqs !== undefined) {
      const wanted = new Set(input.seqs);
      filtered = filtered.filter((entry) => wanted.has(entry.seq));
    } else {
      const since = input.since ?? 0;
      filtered = filtered.filter((entry) => entry.seq > since);
      const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
      if (filtered.length > limit) {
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
      latestSeq: ctx.store.latestSeq(),
      entries: filtered.map((e) => formatBoardEntry(e)),
    };
  });

  const statusPayload =
    input.status === true ? await ctx.getStatus() : undefined;
  return {
    latest_seq: entriesResult.latestSeq,
    entries: entriesResult.entries,
    ...(statusPayload !== undefined ? { status: statusPayload } : {}),
  };
}

function formatBoardEntry(entry: SwarmBoardEntry): JsonRecord {
  return {
    seq: entry.seq,
    ts: entry.ts,
    from: entry.from,
    channel: entry.channel,
    text: entry.text,
    mentions: [...entry.mentions],
    ...(entry.kind !== undefined ? { kind: entry.kind } : {}),
  };
}

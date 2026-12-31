import type { DreamuxLogger, Team } from '@excitedjs/dreamux-types';

import { activeTopicChannels } from './channels.js';
import { resolveMentions, validateChannelName } from './mentions.js';
import type { SwarmRoster } from './roster.js';
import type { SwarmStore } from './store.js';
import {
  COORDINATOR_ALIAS,
  DEFAULT_CHANNEL,
  SwarmDomainError,
  assertActiveWorkerCaller,
  canAccessChannel,
  emitBoardPosted,
  formatSwarmTime,
  getOwn,
  hasOwn,
  type JsonRecord,
  type SwarmBoardEntry,
  type SwarmCaller,
  type SwarmEvent,
  type SwarmStateFile,
  type WatchdogEpochView,
} from './types.js';

export interface SwarmBoardDeps {
  readonly dispatcherId: string;
  readonly team: Team;
  readonly store: SwarmStore;
  readonly roster: SwarmRoster;
  readonly logger: DreamuxLogger;
  readonly lifecycle: { readonly stopped: boolean };
  readonly emit: (event: SwarmEvent) => void;
}

const MAX_DOORBELL_BODY_CHARS = 4_000;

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
): Record<string, number> | undefined {
  return caller.role === 'coordinator'
    ? state.coordinatorReadSeq
    : getOwn(state.members, caller.alias)?.readSeq;
}

async function publishBoardEntry(
  deps: SwarmBoardDeps,
  entry: SwarmBoardEntry,
  initialWarnings: readonly string[],
): Promise<{ delivered: string[]; warnings: string[] }> {
  emitBoardPosted(
    {
      dispatcherId: deps.dispatcherId,
      teamId: deps.team.id,
      emit: deps.emit,
    },
    entry,
  );
  return deliverDoorbells(deps, { entry, initialWarnings });
}

export async function postSwarmMessage(
  deps: SwarmBoardDeps,
  caller: SwarmCaller,
  input: {
    readonly text: string;
    readonly channel?: string | undefined;
  },
): Promise<JsonRecord> {
  const text = input.text.trim();
  if (text === '') {
    throw new SwarmDomainError('text must be a non-empty string');
  }
  const explicitChannel =
    input.channel !== undefined ? validateChannelName(input.channel) : null;

  let committedEntry: SwarmBoardEntry | null = null;
  let committedChannel = DEFAULT_CHANNEL;
  let initialWarnings: readonly string[] = [];
  let lockError: unknown = null;

  try {
    await deps.store.withLock(async () => {
      const state = deps.store.currentState();
      assertActiveWorkerCaller(state, caller);
      const channel =
        explicitChannel ??
        (caller.role === 'worker'
          ? (activeTopicChannels(
              state,
              getOwn(state.members, caller.alias)?.channels ?? [],
            )[0] ?? DEFAULT_CHANNEL)
          : DEFAULT_CHANNEL);
      const ch = getOwn(state.channels, channel);
      if (ch === undefined) {
        throw new SwarmDomainError(`unknown channel '#${channel}'`);
      }
      if (ch.archived) {
        throw new SwarmDomainError(`channel '#${channel}' is archived`);
      }
      if (
        caller.role === 'worker' &&
        !canAccessChannel(state, caller, channel)
      ) {
        throw new SwarmDomainError(
          `worker @${caller.alias} is not subscribed to '#${channel}'`,
        );
      }
      const resolution = resolveMentions(state, caller.alias, text);
      const entry = await deps.store.appendBoard({
        from: caller.alias,
        channel,
        text,
        mentions: resolution.recipients,
      });
      committedEntry = entry;
      committedChannel = channel;
      initialWarnings = resolution.warnings;
      await deps.store.advanceReadCursors(caller, [entry]);
    });
  } catch (error) {
    if (committedEntry === null) throw error;
    lockError = error;
  }

  // If `advanceReadCursors`/`saveState` failed after `board.jsonl` already
  // committed `seq`, still emit `board.posted` and deliver doorbells once
  // before rethrowing the storage error. Retrying `post_message` after such a
  // failure appends a new board entry with a fresh `seq`.
  const entry = committedEntry!;
  if (lockError !== null) {
    try {
      await publishBoardEntry(deps, entry, initialWarnings);
    } catch (publishError) {
      deps.logger.warn(
        { err: publishError, seq: entry.seq },
        'secondary failure publishing committed swarm board entry',
      );
    }
    throw lockError;
  }

  const { delivered, warnings } = await publishBoardEntry(
    deps,
    entry,
    initialWarnings,
  );

  return {
    seq: entry.seq,
    channel: committedChannel,
    woke: delivered,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * Evaluate the stall candidate against the current epoch and append one
 * deterministic `[stall]` board entry inside a single store lock, then emit
 * and wake strictly the single chosen target outside the lock.
 */
export async function commitWatchdogStallAlert(
  deps: SwarmBoardDeps,
  evaluate: (epoch: WatchdogEpochView) => Promise<{
    readonly targetAlias: string;
    readonly channel: string;
    readonly text: string;
  } | null>,
): Promise<boolean> {
  if (deps.lifecycle.stopped) return false;
  const committed = await deps.store.withLock(async () => {
    if (deps.lifecycle.stopped) return null;
    const alert = await evaluate(deps.store.currentWatchdogEpoch());
    if (deps.lifecycle.stopped || alert === null) return null;
    return deps.store.appendBoard({
      from: 'watchdog',
      channel: alert.channel,
      text: alert.text,
      mentions: [alert.targetAlias],
      kind: 'stall',
    });
  });
  if (committed === null) return false;

  await publishBoardEntry(deps, committed, []);
  return true;
}

function formatDoorbellPost(entry: SwarmBoardEntry): string {
  return `[swarm] #${entry.seq} (#${entry.channel}) @${entry.from} (${formatSwarmTime(entry.ts)})\n${entry.text}`;
}

async function deliverDoorbells(
  deps: SwarmBoardDeps,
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
    if (deps.lifecycle.stopped) break;
    try {
      const prepared = await deps.store.withLock(async () => {
        const state = deps.store.currentState();
        let caller: SwarmCaller;
        if (alias === COORDINATOR_ALIAS) {
          caller = { role: 'coordinator', alias };
        } else {
          const member = getOwn(state.members, alias);
          if (member === undefined || member.killed) return null;
          caller = { role: 'worker', alias, concreteName: member.concreteName };
        }
        const tracksChannel = canAccessChannel(state, caller, entry.channel);
        const cursors = readCursors(state, caller);
        const prev =
          tracksChannel && cursors !== undefined
            ? (getOwn(cursors, entry.channel) ?? 0)
            : 0;
        const current = formatDoorbellPost(entry);
        let observed: SwarmBoardEntry[] = [entry];
        let combined = current;
        let overflowed = false;
        if (tracksChannel) {
          const collected: SwarmBoardEntry[] = [];
          let chars = 0;
          await deps.store.forEachEntryAfter(prev, (post) => {
            if (post.seq > entry.seq) return false;
            if (
              post.channel !== entry.channel ||
              (post.seq !== entry.seq &&
                (post.from === alias || post.kind === 'stall'))
            ) {
              return;
            }
            const formatted =
              post.seq === entry.seq ? current : formatDoorbellPost(post);
            const nextChars =
              chars === 0 ? formatted.length : chars + 2 + formatted.length;
            if (nextChars > MAX_DOORBELL_BODY_CHARS) {
              overflowed = true;
              // Record that at least one earlier post preceded `entry` so the
              // recovery hint distinguishes single-post vs unread-range gaps.
              collected.push(post);
              return false;
            }
            collected.push(post);
            chars = nextChars;
          });
          if (collected.length > 0) {
            observed = collected;
            combined = overflowed
              ? ''
              : collected
                  .map((post) =>
                    post.seq === entry.seq ? current : formatDoorbellPost(post),
                  )
                  .join('\n\n');
          }
        }
        if (!overflowed && combined.length <= MAX_DOORBELL_BODY_CHARS) {
          return {
            caller,
            text: combined,
            observed: tracksChannel ? observed : [],
          };
        }
        const singlePostOverflow =
          observed.length === 1 && observed[0]!.seq === entry.seq;
        const hint = singlePostOverflow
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
      if (prepared === null || deps.lifecycle.stopped) continue;

      const { caller, text, observed } = prepared;
      // Deliberately omit `sourceId`: each board post has a monotonic seq and
      // is never retried, so stamping a unique key per doorbell would only
      // evict genuine Channel/cron dedupe keys from Core's bounded ledger.
      const input = {
        text,
        attrs: { from: entry.from, swarm_seq: String(entry.seq) },
      };
      const res =
        caller.role === 'coordinator'
          ? await deps.team.submitLeader(input)
          : await deps.team.members.send(caller.concreteName, {
              ...input,
              activeOnly: true,
            });
      if (res.status !== 'submitted') {
        warnings.push(
          `could not wake @${alias} (${res.status}${res.error ? `: ${res.error}` : ''})`,
        );
        continue;
      }
      if (
        caller.role === 'worker' &&
        !deps.roster.isWorkerToolsAccepted(caller.concreteName)
      ) {
        warnings.push(
          `worker @${alias} launched without accepted Swarm MCP tools (check for conflicting 'swarm' MCP server plugin)`,
        );
        continue;
      }
      delivered.push(alias);
      if (observed.length === 0 || deps.lifecycle.stopped) continue;
      await deps.store.withLock(async () => {
        if (caller.role === 'worker') {
          const current = getOwn(deps.store.currentState().members, alias);
          if (current?.concreteName !== caller.concreteName || current.killed) {
            return;
          }
        }
        await deps.store.advanceReadCursors(caller, observed);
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
  deps: SwarmBoardDeps,
  caller: SwarmCaller,
  input: {
    readonly since?: number | undefined;
    readonly limit?: number | undefined;
    readonly seqs?: readonly number[] | undefined;
    readonly channel?: string | undefined;
  },
): Promise<{ readonly value: JsonRecord }> {
  const readAllChannels = input.channel === '*';
  const channelFilter =
    input.channel !== undefined && !readAllChannels
      ? validateChannelName(input.channel)
      : undefined;
  const entriesResult = await deps.store.withLock(async () => {
    const state = deps.store.currentState();
    assertActiveWorkerCaller(state, caller);
    if (channelFilter !== undefined && !hasOwn(state.channels, channelFilter)) {
      throw new SwarmDomainError(`unknown channel '#${channelFilter}'`);
    }

    let filtered: SwarmBoardEntry[];
    if (input.seqs !== undefined) {
      filtered = await deps.store.readEntriesBySeqs(new Set(input.seqs));
    } else {
      const matchesView = (entry: SwarmBoardEntry): boolean => {
        if (readAllChannels) return true;
        if (channelFilter !== undefined) return entry.channel === channelFilter;
        return seesEntry(state, caller, entry);
      };
      const limit = Math.min(Math.max(input.limit ?? 20, 1), 200);
      filtered =
        input.since !== undefined
          ? await deps.store.readEntriesAfter(input.since, {
              limit,
              predicate: matchesView,
            })
          : await deps.store.readLatestEntries(limit, matchesView);
    }

    await deps.store.advanceReadCursors(caller, filtered);
    return {
      head: deps.store.latestSeq(),
      messages: filtered.map((e) => formatBoardEntry(e)),
    };
  });

  return {
    value: {
      messages: entriesResult.messages,
      head: entriesResult.head,
    },
  };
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

import type {
  Team,
  TeamCreateRepoRequest,
  TeamPluginMemberSummary,
} from '@excitedjs/dreamux-types';

import { assertActiveWorkerCaller } from './board.js';
import { resolveTargetAliases } from './mentions.js';
import type { SwarmStore } from './store.js';
import {
  DEFAULT_CHANNEL,
  type JsonRecord,
  type SwarmCaller,
  type SwarmEvent,
  type SwarmMemberRecord,
} from './types.js';

export interface SwarmLifecycleContext {
  readonly dispatcherId: string;
  readonly team: Team;
  readonly store: SwarmStore;
  /**
   * Unified reservation map: `reservedAliasOrGroup -> parentAlias | null`.
   * A non-null value marks an in-flight helper spawn borrowing that parent's
   * workspace, preventing concurrent kill/model on the parent.
   */
  readonly reservations: Map<string, string | null>;
  readonly isWorkerToolsAccepted: (concreteName: string) => boolean;
  readonly clearWorkerToolsAccepted: (concreteName: string) => void;
  readonly emit: (event: SwarmEvent) => void;
}

interface BorrowerSnapshot {
  readonly alias: string;
  readonly concreteName: string;
}

function hasPendingHelperAdd(
  reservations: ReadonlyMap<string, string | null>,
  ownerAlias: string,
): boolean {
  for (const parent of reservations.values()) {
    if (parent === ownerAlias) return true;
  }
  return false;
}

/**
 * Refuse to close a `share` managed worktree owner while another live Swarm
 * member (outside the batch being closed) is still borrowing that checkout.
 * Uses the pre-list snapshot of potential borrowers so a concurrent model
 * handoff on a borrower cannot hide its checkout behind a newer concreteName.
 */
function assertNoLiveBorrowers(
  potentialBorrowers: readonly BorrowerSnapshot[],
  byConcrete: ReadonlyMap<string, TeamPluginMemberSummary>,
  target: SwarmMemberRecord,
): void {
  if (target.workspace !== 'share') return;
  const targetPath = byConcrete.get(target.concreteName)?.workspacePath;
  if (targetPath === undefined) return;
  const borrowers = potentialBorrowers
    .filter(
      (other) =>
        byConcrete.get(other.concreteName)?.workspacePath === targetPath,
    )
    .map((other) => `@${other.alias}`);
  if (borrowers.length > 0) {
    throw new Error(
      `cannot close '@${target.alias}' while live helper(s) ${borrowers.join(', ')} share its worktree; kill them first`,
    );
  }
}

async function reserveLifecycleTargets(
  ctx: SwarmLifecycleContext,
  targetName: string,
  validate: (
    state: ReturnType<SwarmStore['currentState']>,
    aliases: readonly string[],
  ) => void,
): Promise<{
  targets: SwarmMemberRecord[];
  potentialBorrowers: BorrowerSnapshot[];
}> {
  return ctx.store.withLock(async () => {
    const state = ctx.store.currentState();
    const aliases = resolveTargetAliases(state, targetName);
    if (aliases.length === 0) {
      throw new Error(`unknown swarm member or group '${targetName}'`);
    }
    validate(state, aliases);
    for (const alias of aliases) {
      if (ctx.reservations.has(alias)) {
        throw new Error(
          `swarm member '@${alias}' has another lifecycle operation in progress`,
        );
      }
      if (hasPendingHelperAdd(ctx.reservations, alias)) {
        throw new Error(
          `cannot modify '@${alias}' while it is spawning a helper`,
        );
      }
    }
    const targets = aliases.map((alias) =>
      structuredClone(state.members[alias]!),
    );
    const closingAliases = new Set(aliases);
    const potentialBorrowers = Object.values(state.members)
      .filter((m) => !m.killed && !closingAliases.has(m.alias))
      .map((m) => ({ alias: m.alias, concreteName: m.concreteName }));
    for (const member of targets) ctx.reservations.set(member.alias, null);
    return { targets, potentialBorrowers };
  });
}

export async function killSwarmWorkers(
  ctx: SwarmLifecycleContext,
  caller: SwarmCaller,
  targetName: string,
): Promise<JsonRecord> {
  const { targets, potentialBorrowers } = await reserveLifecycleTargets(
    ctx,
    targetName,
    (state, aliases) => {
      assertActiveWorkerCaller(state, caller);
      if (caller.role === 'worker') {
        for (const alias of aliases) {
          const member = state.members[alias]!;
          if (member.addedBy !== caller.alias) {
            throw new Error(
              `worker @${caller.alias} may only kill helpers it added; @${alias} was added by @${member.addedBy}`,
            );
          }
        }
      }
    },
  );

  const killed: string[] = [];
  const events: SwarmEvent[] = [];
  try {
    const coreMembers = await ctx.team.members.list();
    const byConcrete = new Map(coreMembers.map((m) => [m.name, m]));
    for (const member of targets) {
      if (!member.killed) {
        assertNoLiveBorrowers(potentialBorrowers, byConcrete, member);
      }
    }

    for (const member of targets) {
      if (!member.killed) {
        await ctx.team.members.close(
          member.concreteName,
          `Swarm worker @${member.alias} killed by @${caller.alias}`,
        );
      }
      ctx.clearWorkerToolsAccepted(member.concreteName);
      await ctx.store.withStateLock(async () => {
        const current = ctx.store.currentState().members[member.alias];
        if (current !== undefined) {
          current.killed = true;
          await ctx.store.saveState();
        }
      });
      killed.push(member.alias);
      events.push({
        kind: 'member.updated',
        dispatcherId: ctx.dispatcherId,
        teamId: ctx.team.id,
        alias: member.alias,
        concreteName: member.concreteName,
        killed: true,
        model: member.model,
      });
    }
  } finally {
    for (const member of targets) ctx.reservations.delete(member.alias);
    for (const ev of events) ctx.emit(ev);
  }

  return { killed };
}

export async function switchSwarmWorkerModel(
  ctx: SwarmLifecycleContext,
  caller: SwarmCaller,
  input: {
    readonly name: string;
    readonly model: string;
    readonly reason?: string | undefined;
  },
): Promise<JsonRecord> {
  const runtimes = await ctx.team.members.runtimes();
  const validIds = runtimes.map((r) => r.id);
  if (!validIds.includes(input.model)) {
    throw new Error(
      `unknown model '${input.model}'. Available models: ${validIds.join(', ')}`,
    );
  }

  const { targets: reservedMembers, potentialBorrowers } =
    await reserveLifecycleTargets(ctx, input.name, (state, aliases) => {
      assertActiveWorkerCaller(state, caller);
      for (const alias of aliases) {
        const member = state.members[alias]!;
        if (member.killed) {
          throw new Error(`cannot switch model of killed member '@${alias}'`);
        }
        if (caller.role === 'worker' && member.addedBy !== caller.alias) {
          throw new Error(
            `worker @${caller.alias} may only switch model of helpers it added; @${alias} was added by @${member.addedBy}`,
          );
        }
      }
    });

  const switched: {
    alias: string;
    previous_concrete: string;
    concrete_name: string;
    model: string;
  }[] = [];
  const events: SwarmEvent[] = [];

  try {
    const coreMembers = await ctx.team.members.list();
    const byConcrete = new Map(coreMembers.map((m) => [m.name, m]));
    for (const member of reservedMembers) {
      if (byConcrete.get(member.concreteName)?.busy === true) {
        throw new Error(
          `cannot switch model while '@${member.alias}' is busy; wait until it is idle`,
        );
      }
      assertNoLiveBorrowers(potentialBorrowers, byConcrete, member);
    }

    for (const member of reservedMembers) {
      const closed = await ctx.team.members.close(
        member.concreteName,
        `Swarm model handoff for @${member.alias} to ${input.model}`,
        { ifIdle: true },
      );
      ctx.clearWorkerToolsAccepted(member.concreteName);
      await retireConcreteName(ctx.store, member.concreteName);

      // Recompute visible board context right before spawning this member.
      const contextSummary = await ctx.store.withLock(async () => {
        const current = ctx.store.currentState().members[member.alias];
        const allowed = new Set([
          DEFAULT_CHANNEL,
          ...(current?.channels ?? member.channels),
        ]);
        return ctx.store
          .currentBoard()
          .filter((e) => allowed.has(e.channel))
          .slice(-8)
          .map((e) => `#${e.seq} [#${e.channel}] @${e.from}: ${e.text}`)
          .join('\n');
      });

      // Use Core's authoritative close worktree outcome directly (never stat()).
      let repo: TeamCreateRepoRequest | undefined;
      if (
        member.workspace === 'share' &&
        closed.worktree.cleanupState === 'deleted'
      ) {
        repo = {
          mode: 'managed',
          cleanup: 'delete-on-close',
          ...(closed.worktree.branch !== null
            ? { branch: closed.worktree.branch }
            : {}),
        };
      } else if (closed.worktree.path !== ctx.team.workspace) {
        repo = { mode: 'reuse-cwd', path: closed.worktree.path };
      }

      let createdConcrete: string | null = null;
      const result = await ctx.team.members
        .spawn({
          namePrefix: `swarm-${member.alias}`,
          intent: `Swarm worker @${member.alias} (${input.model})`,
          agentRuntime: input.model,
          ...(repo !== undefined ? { repo } : {}),
          prompt: [
            `[Swarm Model Handoff for @${member.alias}]`,
            `You are continuing as @${member.alias} on runtime ${input.model}.`,
            ...(input.reason !== undefined ? [`Reason: ${input.reason}`] : []),
            ...(contextSummary !== ''
              ? ['', 'Recent board context:', contextSummary]
              : []),
            '',
            'Call `read_board` to catch up and continue any unfinished work.',
          ].join('\n'),
          onCreated: async (newConcreteName) => {
            ctx.clearWorkerToolsAccepted(newConcreteName);
            await ctx.store.withStateLock(async () => {
              const current = ctx.store.currentState().members[member.alias];
              if (current !== undefined) {
                current.concreteName = newConcreteName;
                current.model = input.model;
                await ctx.store.saveState();
                createdConcrete = newConcreteName;
              }
            });
          },
        })
        .catch(async (error: unknown) => {
          if (createdConcrete !== null) {
            await revertReplacement(ctx, member, createdConcrete);
          }
          throw error;
        });

      const toolsAccepted = ctx.isWorkerToolsAccepted(result.member.name);
      if (result.status === 'ambiguous') {
        if (!toolsAccepted) {
          await retireConcreteName(ctx.store, result.member.name);
        }
        events.push({
          kind: 'member.updated',
          dispatcherId: ctx.dispatcherId,
          teamId: ctx.team.id,
          alias: member.alias,
          concreteName: result.member.name,
          killed: false,
          model: input.model,
        });
        throw new Error(
          `model handoff for @${member.alias} did not start (ambiguous${result.error ? `: ${result.error}` : ''})${toolsAccepted ? '' : '; Swarm MCP tools were not accepted on worker launch'}`,
        );
      }

      if (result.status !== 'submitted' || !toolsAccepted) {
        const reason =
          result.status !== 'submitted'
            ? `model handoff for @${member.alias} did not start (${result.status}${result.error ? `: ${result.error}` : ''})`
            : `model handoff for @${member.alias} failed: Swarm MCP tools were not accepted on worker launch (check for conflicting 'swarm' MCP server plugin)`;
        // Close once; if close throws, propagate with the new mapping intact so
        // `kill` / `model` can retry. Roll back only after confirmed close.
        await ctx.team.members.close(result.member.name, reason);
        await revertReplacement(ctx, member, result.member.name);
        throw new Error(reason);
      }

      switched.push({
        alias: member.alias,
        previous_concrete: member.concreteName,
        concrete_name: result.member.name,
        model: input.model,
      });
      events.push({
        kind: 'member.updated',
        dispatcherId: ctx.dispatcherId,
        teamId: ctx.team.id,
        alias: member.alias,
        concreteName: result.member.name,
        killed: false,
        model: input.model,
      });
    }
  } finally {
    for (const member of reservedMembers) ctx.reservations.delete(member.alias);
    for (const ev of events) ctx.emit(ev);
  }

  return { switched };
}

async function revertReplacement(
  ctx: SwarmLifecycleContext,
  previous: SwarmMemberRecord,
  failedConcrete: string,
): Promise<void> {
  ctx.clearWorkerToolsAccepted(failedConcrete);
  await ctx.store.withStateLock(async () => {
    const state = ctx.store.currentState();
    const current = state.members[previous.alias];
    if (current?.concreteName === failedConcrete) {
      current.concreteName = previous.concreteName;
      current.model = previous.model;
    }
    if (!state.retiredConcreteNames.includes(failedConcrete)) {
      state.retiredConcreteNames.push(failedConcrete);
    }
    await ctx.store.saveState();
  });
}

export async function retireConcreteName(
  store: SwarmStore,
  concreteName: string,
): Promise<void> {
  await store.withStateLock(async () => {
    const state = store.currentState();
    if (!state.retiredConcreteNames.includes(concreteName)) {
      state.retiredConcreteNames.push(concreteName);
      await store.saveState();
    }
  });
}

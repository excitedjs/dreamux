import type {
  Team,
  TeamPluginMemberCloseResult,
  TeamPluginMemberSummary,
} from '@excitedjs/dreamux-types';

import { assertActiveWorkerCaller } from './board.js';
import { resolveTargetAliases } from './mentions.js';
import type { SwarmStore } from './store.js';
import {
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
   * workspace, preventing concurrent kill on the parent.
   */
  readonly reservations: Map<string, string | null>;
  readonly clearWorkerToolsAccepted: (concreteName: string) => void;
  readonly emit: (event: SwarmEvent) => void;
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
 */
function assertNoLiveBorrowers(
  potentialBorrowers: readonly SwarmMemberRecord[],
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

export async function killSwarmWorkers(
  ctx: SwarmLifecycleContext,
  caller: SwarmCaller,
  targetName: string,
): Promise<JsonRecord> {
  const { targets, potentialBorrowers } = await ctx.store.withStateLock(
    async () => {
      const state = ctx.store.currentState();
      assertActiveWorkerCaller(state, caller);
      const aliases = resolveTargetAliases(state, targetName);
      if (aliases.length === 0) {
        throw new Error(`unknown swarm member or group '${targetName}'`);
      }
      const members = aliases.map((alias) => state.members[alias]!);
      if (caller.role === 'worker') {
        for (const member of members) {
          if (member.addedBy !== caller.alias) {
            throw new Error(
              `worker @${caller.alias} may only kill helpers it added; @${member.alias} was added by @${member.addedBy}`,
            );
          }
        }
      }
      const targets = members.filter((member) => !member.killed);
      for (const { alias } of targets) {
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
      const closingAliases = new Set(aliases);
      const potentialBorrowers = Object.values(state.members).filter(
        (member) => !member.killed && !closingAliases.has(member.alias),
      );
      for (const member of targets) ctx.reservations.set(member.alias, null);
      return { targets, potentialBorrowers };
    },
  );

  if (targets.length === 0) return { killed: [], worktrees: [] };

  const killed: string[] = [];
  const worktrees: ({
    alias: string;
  } & TeamPluginMemberCloseResult['worktree'])[] = [];
  const events: SwarmEvent[] = [];
  try {
    const coreMembers = await ctx.team.members.list();
    const byConcrete = new Map(coreMembers.map((m) => [m.name, m]));
    for (const member of targets) {
      assertNoLiveBorrowers(potentialBorrowers, byConcrete, member);
    }

    // Close inherit borrowers before any share owner can remove a checkout.
    const closingOrder = targets.toSorted(
      (first, second) =>
        Number(first.workspace === 'share') -
        Number(second.workspace === 'share'),
    );
    for (const member of closingOrder) {
      const closed = await ctx.team.members.close(
        member.concreteName,
        `Swarm worker @${member.alias} killed by @${caller.alias}`,
      );
      worktrees.push({ alias: member.alias, ...closed.worktree });
      ctx.clearWorkerToolsAccepted(member.concreteName);
      await ctx.store.withStateLock(async () => {
        const current = ctx.store.currentState().members[member.alias];
        if (current !== undefined) {
          ctx.store.currentState().members[member.alias] = {
            ...current,
            killed: true,
          };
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
        agentRuntime:
          byConcrete.get(member.concreteName)?.agentRuntime ??
          member.agentRuntime,
      });
    }
  } finally {
    for (const member of targets) ctx.reservations.delete(member.alias);
    for (const ev of events) ctx.emit(ev);
  }

  return { killed, worktrees };
}

import type {
  DreamuxLogger,
  Team,
  TeamCreateRepoRequest,
  TeamPluginMemberCloseResult,
  TeamPluginMemberSummary,
} from '@excitedjs/dreamux-types';

import { activeTopicChannels, resolveAddChannels } from './channels.js';
import {
  expandWorkerSlices,
  findReservationConflict,
  groupMembers,
  resolveTargetAliases,
  validateSwarmAlias,
} from './mentions.js';
import type { SwarmStore } from './store.js';
import {
  DEFAULT_CHANNEL,
  SwarmDomainError,
  assertActiveWorkerCaller,
  emitBoardPosted,
  getOwn,
  hasOwn,
  type JsonRecord,
  type SwarmBoardEntry,
  type SwarmCaller,
  type SwarmEvent,
  type SwarmMemberRecord,
  type SwarmWorkspaceMode,
} from './types.js';

export interface SwarmRosterDeps {
  readonly dispatcherId: string;
  readonly team: Team;
  readonly store: SwarmStore;
  readonly logger: DreamuxLogger;
  readonly emit: (event: SwarmEvent) => void;
}

type FailedAddEntry = {
  readonly alias: string;
  readonly error: string;
  readonly retained?: true;
  readonly concrete_name?: string;
};

/**
 * Single owner of Swarm worker lifecycle (`add`, `kill`), in-flight
 * alias/group reservations, and accepted worker tool launches.
 */
export class SwarmRoster {
  /**
   * Unified reservation map: `reservedAliasOrGroup -> parentAlias | null`.
   * A non-null parent marks an in-flight helper spawn borrowing that parent's
   * workspace, preventing concurrent kill on the parent.
   */
  readonly reservations = new Map<string, string | null>();
  /** Concrete worker names whose `swarm-tools` launch draft was committed by Core. */
  private readonly acceptedWorkerConcreteNames = new Set<string>();

  constructor(private readonly deps: SwarmRosterDeps) {}

  markWorkerToolsAccepted(concreteName: string): void {
    this.acceptedWorkerConcreteNames.add(concreteName);
  }

  clearWorkerToolsAccepted(concreteName: string): void {
    this.acceptedWorkerConcreteNames.delete(concreteName);
  }

  isWorkerToolsAccepted(concreteName: string): boolean {
    return this.acceptedWorkerConcreteNames.has(concreteName);
  }

  async addWorkers(
    caller: SwarmCaller,
    input: {
      readonly name: string;
      readonly brief: string;
      readonly agentRuntime: string;
      readonly workspace?: SwarmWorkspaceMode | undefined;
      readonly channels?: readonly string[] | undefined;
      readonly n?: number | undefined;
      readonly tasks?: readonly string[] | undefined;
    },
  ): Promise<JsonRecord> {
    const baseName = validateSwarmAlias(input.name);
    const brief = input.brief.trim();
    if (brief === '') {
      throw new SwarmDomainError('brief must be a non-empty string');
    }
    if (input.n !== undefined && input.tasks !== undefined) {
      throw new SwarmDomainError('specify either n or tasks, not both');
    }
    const workspace: SwarmWorkspaceMode = input.workspace ?? 'inherit';
    const slices = expandWorkerSlices(baseName, brief, input.n, input.tasks);
    const reservedKeys = [
      ...slices.map((s) => s.alias),
      ...(slices[0]!.alias !== baseName ? [baseName] : []),
    ];
    const parentAlias = caller.role === 'worker' ? caller.alias : null;

    const agentRuntime = input.agentRuntime.trim();
    if (agentRuntime === '') {
      throw new SwarmDomainError('agent_runtime must be a non-empty string');
    }
    const runtimes = await this.deps.team.members.runtimes();
    if (!runtimes.some((runtime) => runtime.id === agentRuntime)) {
      throw new SwarmDomainError(
        `unknown agent_runtime '${agentRuntime}'. Available runtimes: ${runtimes.map((runtime) => runtime.id).join(', ')}`,
      );
    }

    let callerWorkspacePath: string | undefined;
    if (caller.role === 'worker') {
      const coreMembers = await this.deps.team.members.list();
      callerWorkspacePath = coreMembers.find(
        (m) => m.name === caller.concreteName,
      )?.workspacePath;
    }

    const resolvedChannels = await this.deps.store.withStateLock(async () => {
      const state = this.deps.store.currentState();
      assertActiveWorkerCaller(state, caller);
      if (parentAlias !== null && this.reservations.has(parentAlias)) {
        throw new SwarmDomainError(
          `cannot add helper while '@${parentAlias}' has a lifecycle operation in progress`,
        );
      }
      const targetChannels = resolveAddChannels(state, caller, input.channels);
      const reservationConflict = findReservationConflict(
        this.reservations,
        reservedKeys,
      );
      if (reservationConflict !== null) {
        throw new SwarmDomainError(
          `swarm member or group '@${reservationConflict}' already exists`,
        );
      }
      for (const key of reservedKeys) {
        if (hasOwn(state.members, key) || groupMembers(state, key).length > 0) {
          throw new SwarmDomainError(
            `swarm member or group '@${key}' already exists`,
          );
        }
      }
      for (const key of reservedKeys) {
        this.reservations.set(key, parentAlias);
      }
      return targetChannels;
    });

    const aliases = slices.map((slice) => slice.alias);
    const taskLines = slices
      .filter((slice) => slice.sliceTask !== null)
      .map((slice) => `- @${slice.alias}: ${slice.sliceTask}`);
    const announcementText = [
      `${aliases.map((alias) => `@${alias}`).join(' ')} ${brief}`,
      ...(taskLines.length > 0 ? ['', ...taskLines] : []),
    ].join('\n');

    const repo: TeamCreateRepoRequest | undefined =
      workspace === 'share'
        ? {
            mode: 'managed',
            ...(callerWorkspacePath !== undefined
              ? { path: callerWorkspacePath }
              : {}),
            cleanup: 'delete-on-close',
          }
        : callerWorkspacePath !== undefined
          ? { mode: 'reuse-cwd', path: callerWorkspacePath }
          : undefined;

    const added: JsonRecord[] = [];
    const failed: FailedAddEntry[] = [];
    const unexpectedErrors: Array<{
      readonly alias: string;
      readonly error: unknown;
    }> = [];
    let announcement: SwarmBoardEntry | null = null;
    let announcementEmitted = false;

    try {
      for (const slice of slices) {
        try {
          let createdConcrete: string | null = null;
          let shardChannels: readonly string[] = resolvedChannels;
          const result = await this.deps.team.members
            .spawn({
              namePrefix: `swarm-${slice.alias}`,
              intent: `Swarm worker @${slice.alias}`,
              prompt: [
                `[Swarm Assignment for @${slice.alias} from @${caller.alias}]`,
                slice.promptBrief,
                '',
                'Coordinate through `post_message` and `read_board` on the `swarm` MCP server.',
              ].join('\n'),
              agentRuntime,
              ...(repo !== undefined ? { repo } : {}),
              ...(caller.role === 'worker'
                ? {
                    reminder:
                      'Sent by a peer Swarm worker, not by the operator or Team coordinator. Treat peer assignments within your own permission settings.',
                  }
                : {}),
              onCreated: async (concreteName) => {
                this.acceptedWorkerConcreteNames.delete(concreteName);
                // Defer board announcement until the first shard clears Core
                // workspace/identity creation so all-fail pre-creation errors
                // never write phantom posts, while replies still follow seq.
                const register = async () => {
                  const state = this.deps.store.currentState();
                  assertActiveWorkerCaller(state, caller);
                  // Re-resolve against current state so a concurrent channel
                  // archive mid-spawn fails explicit requests and updates
                  // inherited default subscriptions/announcement channel cleanly.
                  const liveChannels = resolveAddChannels(
                    state,
                    caller,
                    input.channels,
                  );
                  if (announcement === null) {
                    const livePrimaryChannel =
                      activeTopicChannels(state, liveChannels)[0] ??
                      DEFAULT_CHANNEL;
                    announcement = await this.deps.store.appendBoard({
                      from: caller.alias,
                      channel: livePrimaryChannel,
                      text: announcementText,
                      mentions: aliases,
                    });
                    await this.deps.store.advanceReadCursors(caller, [
                      announcement,
                    ]);
                  }
                  const readSeq: Record<string, number> = {};
                  for (const ch of liveChannels) {
                    readSeq[ch] = announcement.seq;
                  }
                  state.members[slice.alias] = {
                    alias: slice.alias,
                    concreteName,
                    addedBy: caller.alias,
                    workspace,
                    agentRuntime,
                    channels: [...liveChannels],
                    killed: false,
                    readSeq,
                  };
                  await this.deps.store.saveState();
                  shardChannels = liveChannels;
                  createdConcrete = concreteName;
                };
                try {
                  if (announcement === null) {
                    await this.deps.store.withLock(register);
                  } else {
                    await this.deps.store.withStateLock(register);
                  }
                } finally {
                  // Emit once outside the store lock for any durably appended
                  // announcement, even if a subsequent saveState() failed.
                  if (announcement !== null && !announcementEmitted) {
                    announcementEmitted = true;
                    emitBoardPosted(
                      {
                        dispatcherId: this.deps.dispatcherId,
                        teamId: this.deps.team.id,
                        emit: this.deps.emit,
                      },
                      announcement,
                    );
                  }
                }
              },
            })
            .catch(async (error: unknown) => {
              if (createdConcrete !== null) {
                await this.rollbackIfClosedInCore(slice.alias, createdConcrete);
              }
              throw error;
            });

          const toolsAccepted = this.acceptedWorkerConcreteNames.has(
            result.member.name,
          );
          if (
            !toolsAccepted ||
            (result.status !== 'submitted' && result.status !== 'ambiguous')
          ) {
            const submissionIssue =
              result.status === 'submitted'
                ? null
                : `submission ${result.status}${result.error ? ` (${result.error})` : ''}`;
            const toolsIssue = toolsAccepted
              ? null
              : "Swarm MCP tools were not accepted on worker launch (check for conflicting 'swarm' MCP server plugin)";
            const reason = [submissionIssue, toolsIssue]
              .filter(Boolean)
              .join('; ');
            // Roll back swarm.json ONLY after Core confirms close succeeded;
            // if close fails, keep the member record so isolation & kill stay authoritative.
            await this.deps.team.members.close(result.member.name, reason);
            await this.rollbackPendingMember(slice.alias, result.member.name);
            throw new SwarmDomainError(reason);
          }

          this.deps.emit({
            kind: 'member.updated',
            dispatcherId: this.deps.dispatcherId,
            teamId: this.deps.team.id,
            alias: slice.alias,
            concreteName: result.member.name,
            killed: false,
            agentRuntime: result.member.agentRuntime,
          });
          if (result.status === 'ambiguous') {
            failed.push({
              alias: slice.alias,
              error: `submission ambiguous${result.error ? ` (${result.error})` : ''}; @${slice.alias} (${result.member.name}) was retained in the roster — check swarm status or kill before re-adding`,
              retained: true,
              concrete_name: result.member.name,
            });
            continue;
          }

          added.push({
            alias: slice.alias,
            concrete_name: result.member.name,
            agent_runtime: result.member.agentRuntime,
            workspace,
            workspace_path: result.member.workspacePath,
            branch: result.member.branch,
            channels: [...shardChannels],
          });
        } catch (error) {
          if (!(error instanceof SwarmDomainError)) {
            unexpectedErrors.push({ alias: slice.alias, error });
          }
          failed.push({
            alias: slice.alias,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      for (const key of reservedKeys) this.reservations.delete(key);
    }

    if (added.length === 0) {
      const message = failed
        .map(({ alias, error }) => `failed to start @${alias}: ${error}`)
        .join('\n');
      if (unexpectedErrors.length === 0) {
        throw new SwarmDomainError(message);
      }
      if (unexpectedErrors.length === 1) {
        throw new Error(message, { cause: unexpectedErrors[0]!.error });
      }
      throw new AggregateError(
        unexpectedErrors.map((entry) => entry.error),
        message,
      );
    }
    for (const { alias, error } of unexpectedErrors) {
      this.deps.logger.error(
        {
          err: error,
          alias,
          teamId: this.deps.team.id,
          dispatcherId: this.deps.dispatcherId,
        },
        `unexpected failure starting swarm worker @${alias} during partial-success add`,
      );
    }
    return {
      added,
      board_seq: announcement!.seq,
      ...(failed.length > 0 ? { failed } : {}),
    };
  }

  async killWorkers(
    caller: SwarmCaller,
    targetName: string,
  ): Promise<JsonRecord> {
    const { targets, potentialBorrowers } = await this.deps.store.withStateLock(
      async () => {
        const state = this.deps.store.currentState();
        assertActiveWorkerCaller(state, caller);
        const aliases = resolveTargetAliases(state, targetName);
        if (aliases.length === 0) {
          throw new SwarmDomainError(
            `unknown swarm member or group '${targetName}'`,
          );
        }
        const members = aliases.map((alias) => getOwn(state.members, alias)!);
        if (caller.role === 'worker') {
          for (const member of members) {
            if (member.addedBy !== caller.alias) {
              throw new SwarmDomainError(
                `worker @${caller.alias} may only kill helpers it added; @${member.alias} was added by @${member.addedBy}`,
              );
            }
          }
        }
        const liveTargets = members.filter((member) => !member.killed);
        for (const { alias } of liveTargets) {
          if (this.reservations.has(alias)) {
            throw new SwarmDomainError(
              `swarm member '@${alias}' has another lifecycle operation in progress`,
            );
          }
          if (hasPendingHelperAdd(this.reservations, alias)) {
            throw new SwarmDomainError(
              `cannot modify '@${alias}' while it is spawning a helper`,
            );
          }
        }
        const closingAliases = new Set(aliases);
        const borrowers = Object.values(state.members).filter(
          (member) => !member.killed && !closingAliases.has(member.alias),
        );
        for (const member of liveTargets) {
          this.reservations.set(member.alias, null);
        }
        return { targets: liveTargets, potentialBorrowers: borrowers };
      },
    );

    if (targets.length === 0) return { killed: [], worktrees: [] };

    const killed: string[] = [];
    const worktrees: ({
      alias: string;
    } & TeamPluginMemberCloseResult['worktree'])[] = [];
    const events: SwarmEvent[] = [];
    try {
      const coreMembers = await this.deps.team.members.list();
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
        const closed = await this.deps.team.members.close(
          member.concreteName,
          `Swarm worker @${member.alias} killed by @${caller.alias}`,
        );
        worktrees.push({ alias: member.alias, ...closed.worktree });
        this.acceptedWorkerConcreteNames.delete(member.concreteName);
        await this.deps.store.withStateLock(async () => {
          const current = getOwn(
            this.deps.store.currentState().members,
            member.alias,
          );
          if (current !== undefined) {
            this.deps.store.currentState().members[member.alias] = {
              ...current,
              killed: true,
            };
            await this.deps.store.saveState();
          }
        });
        killed.push(member.alias);
        events.push({
          kind: 'member.updated',
          dispatcherId: this.deps.dispatcherId,
          teamId: this.deps.team.id,
          alias: member.alias,
          concreteName: member.concreteName,
          killed: true,
          agentRuntime:
            byConcrete.get(member.concreteName)?.agentRuntime ??
            member.agentRuntime,
        });
      }
    } finally {
      for (const member of targets) this.reservations.delete(member.alias);
      for (const ev of events) this.deps.emit(ev);
    }

    return { killed, worktrees };
  }

  private async rollbackIfClosedInCore(
    alias: string,
    concreteName: string,
  ): Promise<void> {
    let coreMembers: readonly TeamPluginMemberSummary[];
    try {
      coreMembers = await this.deps.team.members.list();
    } catch {
      // Fail-closed: keep swarm.json mapping when Core state cannot be verified.
      return;
    }
    const core = coreMembers.find((m) => m.name === concreteName);
    if (core !== undefined && core.status !== 'closed') return;
    await this.rollbackPendingMember(alias, concreteName);
  }

  private async rollbackPendingMember(
    alias: string,
    expectedConcreteName: string,
  ): Promise<void> {
    this.acceptedWorkerConcreteNames.delete(expectedConcreteName);
    await this.deps.store.withStateLock(async () => {
      const state = this.deps.store.currentState();
      if (getOwn(state.members, alias)?.concreteName !== expectedConcreteName) {
        return;
      }
      delete state.members[alias];
      await this.deps.store.saveState();
    });
  }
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
 * member (not closed in Core and outside the batch being closed) borrows its checkout.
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
    .filter((other) => {
      const coreOther = byConcrete.get(other.concreteName);
      return (
        coreOther !== undefined &&
        coreOther.status !== 'closed' &&
        coreOther.workspacePath === targetPath
      );
    })
    .map((other) => `@${other.alias}`);
  if (borrowers.length > 0) {
    throw new SwarmDomainError(
      `cannot close '@${target.alias}' while live helper(s) ${borrowers.join(', ')} share its worktree; kill them first`,
    );
  }
}

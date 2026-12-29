import type {
  DreamuxLogger,
  Team,
  TeamCreateRepoRequest,
  TeamLeaderInputContext,
  TeamLeaderLaunchDraft,
  TeammateLaunchDraft,
} from '@excitedjs/dreamux-types';

import {
  assertActiveWorkerCaller,
  commitWatchdogStallAlert,
  formatPlan,
  formatSwarmTime,
  manageSwarmChannel,
  manageSwarmPlan,
  postSwarmMessage,
  readSwarmBoard,
  resolveAddChannels,
  type SwarmBoardContext,
  type SwarmRosterMemberRow,
  type SwarmStatusSnapshot,
} from './board.js';
import {
  killSwarmWorkers,
  retireConcreteName,
  switchSwarmWorkerModel,
  type SwarmLifecycleContext,
} from './handoff.js';
import {
  expandWorkerSlices,
  groupMembers,
  isMemberCollaborating,
  validateSwarmAlias,
} from './mentions.js';
import { buildSwarmMcpServer } from './mcp.js';
import { SwarmStore } from './store.js';
import {
  COORDINATOR_ALIAS,
  DEFAULT_CHANNEL,
  type JsonRecord,
  type SwarmCaller,
  type SwarmEvent,
  type SwarmPlanTask,
  type SwarmPlanThread,
  type SwarmPluginConfig,
  type SwarmWorkspaceMode,
} from './types.js';
import { StallWatchdog } from './watchdog.js';

const SWARM_TRIGGER_REGEX = /\bswarm\s+it\b/i;

export interface TeamSwarmDeps {
  readonly dispatcherId: string;
  readonly team: Team;
  readonly stateDir: string;
  readonly skillsDir: string;
  readonly config: SwarmPluginConfig;
  readonly logger: DreamuxLogger;
  readonly emit: (event: SwarmEvent) => void;
}

export class TeamSwarm {
  readonly store: SwarmStore;
  readonly watchdog: StallWatchdog;
  private readonly boardContext: SwarmBoardContext;
  private readonly lifecycleContext: SwarmLifecycleContext;
  /**
   * Unified reservation map: `reservedAliasOrGroup -> parentAlias | null`.
   * Aliases and groups share one namespace; a non-null parent marks an
   * in-flight helper spawn borrowing that parent's workspace.
   */
  private readonly reservations = new Map<string, string | null>();
  /** Concrete worker names whose `swarm-tools` launch draft was accepted by Core. */
  private readonly acceptedWorkerConcreteNames = new Set<string>();
  private leaderInjected = false;
  private stopped = false;

  constructor(private readonly deps: TeamSwarmDeps) {
    this.store = new SwarmStore(deps.stateDir);
    this.boardContext = {
      dispatcherId: deps.dispatcherId,
      team: deps.team,
      store: this.store,
      emit: deps.emit,
      getStatusSnapshot: () => this.statusSnapshot(),
      isStopped: () => this.stopped,
      isAliasBusy: (alias) => this.reservations.has(alias),
      isWorkerToolsAccepted: (name) =>
        this.acceptedWorkerConcreteNames.has(name),
    };
    this.lifecycleContext = {
      dispatcherId: deps.dispatcherId,
      team: deps.team,
      store: this.store,
      reservations: this.reservations,
      isWorkerToolsAccepted: (name) =>
        this.acceptedWorkerConcreteNames.has(name),
      clearWorkerToolsAccepted: (name) => {
        this.acceptedWorkerConcreteNames.delete(name);
      },
      emit: deps.emit,
    };
    this.watchdog = new StallWatchdog(
      deps.config,
      {
        readSnapshot: () =>
          this.store.withLock(async () => ({
            state: structuredClone(this.store.currentState()),
            board: [...this.store.currentBoard()],
          })),
        isLeaderBusy: () => this.deps.team.leaderBusy(),
        listCoreMembers: () => this.deps.team.members.list(),
        commitStallAlert: (evaluate) =>
          commitWatchdogStallAlert(this.boardContext, evaluate),
      },
      deps.logger,
    );
  }

  stop(): void {
    this.stopped = true;
    this.watchdog.stop();
  }

  async handleLeaderInput(ctx: TeamLeaderInputContext): Promise<void> {
    if (this.stopped) return;
    if (!SWARM_TRIGGER_REGEX.test(ctx.text)) return;
    await this.store.withStateLock(async () => {
      const state = this.store.currentState();
      if (!state.active) {
        state.active = true;
        await this.store.saveState();
      }
    });
    if (!this.leaderInjected) {
      ctx.refreshLaunch = true;
    }
  }

  async handleLeaderLaunch(draft: TeamLeaderLaunchDraft): Promise<void> {
    this.leaderInjected = false;
    if (this.stopped) return;
    const active = await this.store.isPersistedActive();
    if (!active) return;
    draft.mcpServers.push(
      buildSwarmMcpServer(this, {
        role: 'coordinator',
        alias: COORDINATOR_ALIAS,
      }),
    );
    draft.skillSources.push({
      name: 'swarm',
      path: this.deps.skillsDir,
      source: 'plugin:swarm',
    });
    draft.instructions.push(
      [
        `You are the Swarm coordinator (@${COORDINATOR_ALIAS}) for Dreamux Team ${JSON.stringify(this.deps.team.name)} (leader agent ${JSON.stringify(draft.leaderName)}).`,
        'Use the Dreamux `swarm` MCP server (`swarm`, `post_message`, `read_board`) as the sole Swarm orchestration surface — never invoke a single-runtime private swarm tool.',
        '`@name` is a wakeup doorbell, never a CC: brief workers to `@mention` only the next peer in handoffs and tag `@coordinator` only for final `[done]` deliverables, blockers/decisions, or when no next peer exists.',
        'Refer to earlier posts by `#seq` instead of copy-pasting reports, never reply to `[stall]` alerts, and post `[done] <summary>` (with no `@`) when finished so the watchdog goes dormant.',
        'Consult the bundled `swarm` skill for full roster, channel, plan, and coordination conventions.',
      ].join(' '),
    );
    // Only mark injected and start watchdog (covering rebuild too) once Core accepts this draft.
    draft.onAccepted = () => {
      if (!this.stopped) this.watchdog.start();
      this.leaderInjected = true;
    };
  }

  /**
   * Independent isolation tap: reads ONLY `swarm.json` via `withStateLock` and
   * suppresses Dreamux's default `teammate` MCP channel for confirmed Swarm
   * members (active or retired) even if `swarm-tools` collides on MCP name.
   */
  async handleTeammateIsolation(
    draft: TeammateLaunchDraft,
    concreteName: string,
  ): Promise<void> {
    if (this.stopped) return;
    const owned = await this.store.withStateLock(async () => {
      const state = this.store.currentState();
      if (!state.active) return false;
      if (state.retiredConcreteNames.includes(concreteName)) return true;
      return Object.values(state.members).some(
        (m) => m.concreteName === concreteName,
      );
    });
    if (owned) {
      draft.suppressDefaultMemberChannel = true;
    }
  }

  async handleTeammateTools(
    draft: TeammateLaunchDraft,
    concreteName: string,
  ): Promise<void> {
    this.acceptedWorkerConcreteNames.delete(concreteName);
    if (this.stopped) return;
    const lookup = await this.store.withStateLock(async () => {
      const state = this.store.currentState();
      if (!state.active) return { kind: 'none' as const };
      if (state.retiredConcreteNames.includes(concreteName)) {
        return { kind: 'retired' as const };
      }
      const found = Object.values(state.members).find(
        (m) => m.concreteName === concreteName,
      );
      if (found === undefined) return { kind: 'none' as const };
      if (found.killed) return { kind: 'retired' as const };
      return { kind: 'active' as const, member: structuredClone(found) };
    });

    if (lookup.kind === 'none') return;
    if (lookup.kind === 'retired') {
      draft.instructions.push(
        'This Swarm worker instance was permanently killed or replaced and no longer holds Swarm collaboration privileges.',
      );
      return;
    }

    const { member } = lookup;
    draft.mcpServers.push(
      buildSwarmMcpServer(this, {
        role: 'worker',
        alias: member.alias,
        concreteName: member.concreteName,
      }),
    );
    draft.skillSources.push({
      name: 'swarm',
      path: this.deps.skillsDir,
      source: 'plugin:swarm',
    });
    const channelList = member.channels.map((ch) => `#${ch}`).join(', ');
    const defaultChannel =
      member.channels.find((ch) => ch !== DEFAULT_CHANNEL) ?? DEFAULT_CHANNEL;
    draft.instructions.push(
      [
        `You are @${member.alias}, one agent in a Dreamux Swarm on Team ${JSON.stringify(this.deps.team.name)} (added by @${member.addedBy}; subscribed channels: ${channelList}; default post channel: #${defaultChannel}).`,
        "Stay strictly within your assigned ownership and files — never edit another worker's files. Verify your work before posting.",
        'Communicate strictly through `post_message` and `read_board` on the Dreamux `swarm` MCP server; ending your turn parks you at zero cost until an `@mention` wakes you.',
        '`@name` is a wakeup doorbell, never a CC: on peer-to-peer handoffs (`author <-> verifier`), `@mention` only the peer(s) who act next, and tag `@coordinator` only when your final deliverable is ready (`@coordinator [done] <summary>`), on a blocker/decision, or when no next peer exists.',
        'Start your final completion post with `[done]` after the `@mention` (e.g. `@coordinator [done] <summary>`). Refer to earlier posts by `#seq` instead of copy-pasting reports. Post claims, questions, or results only — no greetings or empty acknowledgements. Never reply to `[stall]` alerts.',
        `You may call \`swarm\` with \`status\`, \`models\`, \`add\` (helpers report back to @${member.alias}), \`kill\` or \`model\` (only idle helpers you added), and \`channel\` (\`list\`, \`subscribe\`, \`unsubscribe\` for yourself or your helpers). Report blockers to @${member.addedBy} or @coordinator.`,
      ].join(' '),
    );
    draft.onAccepted = () => {
      this.acceptedWorkerConcreteNames.add(concreteName);
    };
  }

  async setTitle(title: string): Promise<JsonRecord> {
    const trimmed = title.trim();
    if (trimmed === '') throw new Error('title must be a non-empty string');
    await this.store.withStateLock(async () => {
      this.store.currentState().title = trimmed;
      await this.store.saveState();
    });
    return { title: trimmed };
  }

  async listModels(): Promise<JsonRecord> {
    const runtimes = await this.deps.team.members.runtimes();
    return {
      models: runtimes.map((rt) => ({
        id: rt.id,
        ...(rt.description !== undefined
          ? { description: rt.description }
          : {}),
        ...(rt.tags !== undefined ? { tags: [...rt.tags] } : {}),
      })),
    };
  }

  async status(): Promise<JsonRecord> {
    return (await this.statusSnapshot()).payload;
  }

  private async statusSnapshot(): Promise<SwarmStatusSnapshot> {
    const coreMembers = await this.deps.team.members.list();
    const byConcrete = new Map(coreMembers.map((m) => [m.name, m]));
    const leaderBusy = this.deps.team.leaderBusy();

    return this.store.withLock(async () => {
      const state = this.store.currentState();
      const board = this.store.currentBoard();
      const head = this.store.latestSeq();
      const lastPostByAuthor = new Map<string, { seq: number; ts: number }>();
      for (const entry of board) {
        if (entry.kind === 'stall') continue;
        lastPostByAuthor.set(entry.from, { seq: entry.seq, ts: entry.ts });
      }
      const maxReadSeq = (record: Readonly<Record<string, number>>): number => {
        let best = 0;
        for (const seq of Object.values(record)) {
          if (seq > best) best = seq;
        }
        return best;
      };
      const coordLastPost = lastPostByAuthor.get(COORDINATOR_ALIAS) ?? null;
      const coordinatorRow: SwarmRosterMemberRow = {
        name: COORDINATOR_ALIAS,
        role: 'coordinator',
        state: leaderBusy ? 'working' : 'waiting',
        killed: false,
        last_read_seq: maxReadSeq(state.coordinatorReadSeq),
        read_seq: { ...state.coordinatorReadSeq },
        last_post_seq: coordLastPost?.seq ?? null,
        last_post_time:
          coordLastPost !== null ? formatSwarmTime(coordLastPost.ts) : null,
        channels: Object.keys(state.channels),
      };
      const workerRows: SwarmRosterMemberRow[] = Object.values(
        state.members,
      ).map((m) => {
        const core = byConcrete.get(m.concreteName);
        const stateLabel: SwarmRosterMemberRow['state'] = m.killed
          ? 'killed'
          : !isMemberCollaborating(state, m) || core === undefined
            ? 'stopped'
            : core.busy
              ? 'working'
              : core.status === 'closed' || core.status === 'stopped'
                ? 'stopped'
                : 'waiting';
        const lastPost = lastPostByAuthor.get(m.alias) ?? null;
        return {
          name: m.alias,
          role: 'worker',
          state: stateLabel,
          killed: m.killed,
          last_read_seq: maxReadSeq(m.readSeq),
          read_seq: { ...m.readSeq },
          last_post_seq: lastPost?.seq ?? null,
          last_post_time:
            lastPost !== null ? formatSwarmTime(lastPost.ts) : null,
          concrete_name: m.concreteName,
          added_by: m.addedBy,
          group: m.group,
          model: core?.agentRuntime ?? m.model,
          workspace: m.workspace,
          workspace_path: core?.workspacePath ?? null,
          branch: core?.branch ?? null,
          channels: [...m.channels],
        };
      });
      const members: SwarmRosterMemberRow[] = [coordinatorRow, ...workerRows];
      const channels = Object.values(state.channels).map((ch) => ({
        name: ch.name,
        description: ch.description,
        archived: ch.archived,
      }));
      const payload: JsonRecord = {
        head,
        title: state.title,
        active: state.active,
        members: members.map((row) => ({ ...row }) as unknown as JsonRecord),
        channels,
        plan: formatPlan(this.store.currentPlan()),
      };
      return { head, members, payload };
    });
  }

  async addWorkers(
    caller: SwarmCaller,
    input: {
      readonly name: string;
      readonly brief: string;
      readonly model?: string | undefined;
      readonly workspace?: SwarmWorkspaceMode | undefined;
      readonly channels?: readonly string[] | undefined;
      readonly n?: number | undefined;
      readonly tasks?: readonly string[] | undefined;
    },
  ): Promise<JsonRecord> {
    const baseName = validateSwarmAlias(input.name);
    const brief = input.brief.trim();
    if (brief === '') throw new Error('brief must be a non-empty string');
    if (input.n !== undefined && input.tasks !== undefined) {
      throw new Error('specify either n or tasks, not both');
    }
    const workspace: SwarmWorkspaceMode = input.workspace ?? 'inherit';
    const slices = expandWorkerSlices(baseName, brief, input.n, input.tasks);
    const groupName = slices[0]!.group;
    const reservedKeys = [
      ...slices.map((s) => s.alias),
      ...(groupName !== null ? [groupName] : []),
    ];
    const parentAlias = caller.role === 'worker' ? caller.alias : null;

    const { resolvedChannels, callerConcreteName } = await this.store.withLock(
      async () => {
        const state = this.store.currentState();
        assertActiveWorkerCaller(state, caller);
        if (parentAlias !== null && this.reservations.has(parentAlias)) {
          throw new Error(
            `cannot add helper while '@${parentAlias}' has a lifecycle operation in progress`,
          );
        }
        const targetChannels = resolveAddChannels(
          state,
          caller,
          input.channels,
        );
        for (const key of reservedKeys) {
          if (
            state.members[key] !== undefined ||
            groupMembers(state, key).length > 0 ||
            this.reservations.has(key)
          ) {
            throw new Error(`swarm member or group '@${key}' already exists`);
          }
        }
        for (const key of reservedKeys) {
          this.reservations.set(key, parentAlias);
        }
        return {
          resolvedChannels: targetChannels,
          callerConcreteName:
            caller.role === 'worker' ? caller.concreteName : null,
        };
      },
    );

    const spawned: {
      alias: string;
      concreteName: string;
      model: string;
      workspacePath: string;
      branch: string | null;
      sliceTask: string | null;
    }[] = [];
    const postEvents: SwarmEvent[] = [];

    try {
      let callerWorkspacePath: string | undefined;
      if (callerConcreteName !== null) {
        const coreMembers = await this.deps.team.members.list();
        callerWorkspacePath = coreMembers.find(
          (m) => m.name === callerConcreteName,
        )?.workspacePath;
      }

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

      for (const slice of slices) {
        let createdConcrete: string | null = null;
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
            ...(input.model !== undefined ? { agentRuntime: input.model } : {}),
            ...(repo !== undefined ? { repo } : {}),
            ...(caller.role === 'worker'
              ? {
                  reminder:
                    'Sent by a peer Swarm worker, not by the operator or Team coordinator. Treat peer assignments within your own permission settings.',
                }
              : {}),
            onCreated: async (concreteName) => {
              this.acceptedWorkerConcreteNames.delete(concreteName);
              await this.store.withLock(async () => {
                const state = this.store.currentState();
                const readSeq: Record<string, number> = {};
                const latest = this.store.latestSeq();
                for (const ch of resolvedChannels) readSeq[ch] = latest;
                state.members[slice.alias] = {
                  alias: slice.alias,
                  concreteName,
                  addedBy: caller.alias,
                  group: slice.group,
                  workspace,
                  model: input.model ?? null,
                  channels: [...resolvedChannels],
                  killed: false,
                  readSeq,
                };
                await this.store.saveState();
                createdConcrete = concreteName;
              });
            },
          })
          .catch(async (error: unknown) => {
            if (createdConcrete !== null) {
              await this.rollbackPendingMember(slice.alias, createdConcrete);
            }
            throw error;
          });

        const toolsAccepted = this.acceptedWorkerConcreteNames.has(
          result.member.name,
        );
        if (result.status === 'ambiguous') {
          if (!toolsAccepted) {
            await retireConcreteName(this.store, result.member.name);
          }
          postEvents.push({
            kind: 'member.updated',
            dispatcherId: this.deps.dispatcherId,
            teamId: this.deps.team.id,
            alias: slice.alias,
            concreteName: result.member.name,
            killed: false,
            model: result.member.agentRuntime,
          });
          throw new Error(
            `failed to start @${slice.alias}: submission ambiguous${result.error ? ` (${result.error})` : ''}${toolsAccepted ? '' : '; Swarm MCP tools were not accepted on worker launch'}`,
          );
        }

        if (result.status !== 'submitted' || !toolsAccepted) {
          const reason =
            result.status !== 'submitted'
              ? `failed to start @${slice.alias}: submission ${result.status}${result.error ? ` (${result.error})` : ''}`
              : `failed to start @${slice.alias}: Swarm MCP tools were not accepted on worker launch (check for conflicting 'swarm' MCP server plugin)`;
          // Close once; if close throws, propagate with the alias mapping
          // intact so `kill` / `model` can retry. Roll back only after close succeeds.
          await this.deps.team.members.close(result.member.name, reason);
          await this.rollbackPendingMember(slice.alias, result.member.name);
          throw new Error(reason);
        }

        spawned.push({
          alias: slice.alias,
          concreteName: result.member.name,
          model: result.member.agentRuntime,
          workspacePath: result.member.workspacePath,
          branch: result.member.branch,
          sliceTask: slice.sliceTask,
        });
        postEvents.push({
          kind: 'member.updated',
          dispatcherId: this.deps.dispatcherId,
          teamId: this.deps.team.id,
          alias: slice.alias,
          concreteName: result.member.name,
          killed: false,
          model: result.member.agentRuntime,
        });
      }
    } catch (error) {
      for (const ev of postEvents) this.deps.emit(ev);
      throw error;
    } finally {
      for (const key of reservedKeys) this.reservations.delete(key);
    }

    const primaryChannel =
      resolvedChannels.find((c) => c !== DEFAULT_CHANNEL) ?? DEFAULT_CHANNEL;
    const taskLines = spawned
      .filter((s) => s.sliceTask !== null)
      .map((s) => `- @${s.alias}: ${s.sliceTask}`);
    const announcementText = [
      `${spawned.map((s) => `@${s.alias}`).join(' ')} ${brief}`,
      ...(taskLines.length > 0 ? ['', ...taskLines] : []),
    ].join('\n');

    const announcement = await this.store.withLock(async () => {
      const entry = await this.store.appendBoard({
        from: caller.alias,
        channel: primaryChannel,
        text: announcementText,
        mentions: spawned.map((s) => s.alias),
      });
      const state = this.store.currentState();
      if (caller.role === 'coordinator') {
        state.coordinatorReadSeq[primaryChannel] = Math.max(
          state.coordinatorReadSeq[primaryChannel] ?? 0,
          entry.seq,
        );
      } else if (caller.role === 'worker') {
        const sender = state.members[caller.alias];
        if (sender !== undefined) {
          sender.readSeq[primaryChannel] = Math.max(
            sender.readSeq[primaryChannel] ?? 0,
            entry.seq,
          );
        }
      }
      for (const s of spawned) {
        const member = state.members[s.alias];
        if (member !== undefined) {
          member.readSeq[primaryChannel] = Math.max(
            member.readSeq[primaryChannel] ?? 0,
            entry.seq,
          );
        }
      }
      await this.store.saveState();
      return entry;
    });

    for (const ev of postEvents) this.deps.emit(ev);
    this.deps.emit({
      kind: 'board.posted',
      dispatcherId: this.deps.dispatcherId,
      teamId: this.deps.team.id,
      entry: announcement,
    });

    return {
      added: spawned.map((s) => ({
        alias: s.alias,
        concrete_name: s.concreteName,
        model: s.model,
        workspace,
        workspace_path: s.workspacePath,
        branch: s.branch,
        channels: resolvedChannels,
      })),
      board_seq: announcement.seq,
    };
  }

  killWorkers(caller: SwarmCaller, targetName: string): Promise<JsonRecord> {
    return killSwarmWorkers(this.lifecycleContext, caller, targetName);
  }

  switchModel(
    caller: SwarmCaller,
    input: {
      readonly name: string;
      readonly model: string;
      readonly reason?: string | undefined;
    },
  ): Promise<JsonRecord> {
    return switchSwarmWorkerModel(this.lifecycleContext, caller, input);
  }

  manageChannel(
    caller: SwarmCaller,
    input: {
      readonly op: 'create' | 'list' | 'subscribe' | 'unsubscribe' | 'archive';
      readonly channel?: string | undefined;
      readonly description?: string | undefined;
      readonly member?: string | undefined;
    },
  ): Promise<JsonRecord> {
    return manageSwarmChannel(this.boardContext, caller, input);
  }

  managePlan(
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
    return manageSwarmPlan(this.boardContext, caller, input);
  }

  postMessage(
    caller: SwarmCaller,
    input: {
      readonly text: string;
      readonly channel?: string | undefined;
    },
  ): Promise<JsonRecord> {
    return postSwarmMessage(this.boardContext, caller, input);
  }

  readBoard(
    caller: SwarmCaller,
    input: {
      readonly since?: number | undefined;
      readonly limit?: number | undefined;
      readonly seqs?: readonly number[] | undefined;
      readonly channel?: string | undefined;
      readonly status?: boolean | undefined;
    },
  ): Promise<{ readonly structured: JsonRecord; readonly text?: string }> {
    return readSwarmBoard(this.boardContext, caller, input);
  }

  private async rollbackPendingMember(
    alias: string,
    expectedConcreteName: string,
  ): Promise<void> {
    this.acceptedWorkerConcreteNames.delete(expectedConcreteName);
    await this.store.withStateLock(async () => {
      const state = this.store.currentState();
      if (state.members[alias]?.concreteName !== expectedConcreteName) return;
      delete state.members[alias];
      if (!state.retiredConcreteNames.includes(expectedConcreteName)) {
        state.retiredConcreteNames.push(expectedConcreteName);
      }
      await this.store.saveState();
    });
  }
}

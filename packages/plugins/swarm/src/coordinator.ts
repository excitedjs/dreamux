import type {
  DreamuxLogger,
  Team,
  TeamLeaderInputContext,
  TeamLeaderLaunchDraft,
  TeammateLaunchDraft,
} from '@excitedjs/dreamux-types';

import {
  commitWatchdogStallAlert,
  postSwarmMessage,
  readSwarmBoard,
  type SwarmBoardDeps,
} from './board.js';
import { activeTopicChannels, manageSwarmChannel } from './channels.js';
import { buildSwarmMcpServer } from './mcp.js';
import { manageSwarmPlan } from './plan.js';
import { SwarmRoster } from './roster.js';
import { getSwarmStatusSnapshot, readSwarmStatusTable } from './status.js';
import { SwarmStore } from './store.js';
import {
  COORDINATOR_ALIAS,
  DEFAULT_CHANNEL,
  SwarmDomainError,
  type JsonRecord,
  type SwarmCaller,
  type SwarmEvent,
  type SwarmPlanContent,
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

/**
 * Per-Team Swarm coordinator facade: owns durable state, worker roster, stall
 * watchdog, and the four Core plugin hooks (`leaderInput`, `leaderLaunch`,
 * `teammateLaunch` isolation, `teammateLaunch` tools).
 */
export class TeamSwarm {
  readonly store: SwarmStore;
  readonly roster: SwarmRoster;
  readonly watchdog: StallWatchdog;
  private readonly boardDeps: SwarmBoardDeps;
  private readonly lifecycle = { stopped: false };
  private leaderInjected = false;

  constructor(private readonly deps: TeamSwarmDeps) {
    this.store = new SwarmStore(deps.stateDir);
    this.roster = new SwarmRoster({
      dispatcherId: deps.dispatcherId,
      team: deps.team,
      store: this.store,
      emit: deps.emit,
    });
    this.boardDeps = {
      dispatcherId: deps.dispatcherId,
      team: deps.team,
      store: this.store,
      roster: this.roster,
      lifecycle: this.lifecycle,
      emit: deps.emit,
    };
    this.watchdog = new StallWatchdog(
      deps.config,
      {
        isLeaderBusy: () => this.deps.team.leaderBusy(),
        hasCandidate: (now, evaluate) =>
          this.store.withLock(async () => {
            const state = this.store.currentState();
            if (!state.active) return false;
            const lastReal = this.store.currentLastRealPost();
            if (
              lastReal === null ||
              now - lastReal.ts < deps.config.stallIdleThresholdMs
            ) {
              return false;
            }
            const epochBoard = await this.store.readEntriesAfter(
              this.store.currentLastDoneSeq(),
            );
            return evaluate(state, epochBoard);
          }),
        listCoreMembers: () => this.deps.team.members.list(),
        commitStallAlert: (evaluate) =>
          commitWatchdogStallAlert(this.boardDeps, evaluate),
      },
      deps.logger,
    );
  }

  stop(): void {
    this.lifecycle.stopped = true;
    this.watchdog.stop();
  }

  async handleLeaderInput(ctx: TeamLeaderInputContext): Promise<void> {
    if (this.lifecycle.stopped) return;
    if (ctx.origin !== 'channel' && ctx.origin !== 'dispatcher') return;
    if (!SWARM_TRIGGER_REGEX.test(ctx.text)) {
      if (!this.leaderInjected && (await this.store.isPersistedActive())) {
        ctx.refreshLaunch = true;
      }
      return;
    }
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
    if (this.lifecycle.stopped) return;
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
    // Only mark injected and start watchdog (covering rebuild too) once Core commits this draft.
    draft.onAccepted = () => {
      if (!this.lifecycle.stopped) this.watchdog.start();
      this.leaderInjected = true;
    };
  }

  /**
   * Independent isolation tap: reads ONLY `swarm.json` via `withStateLock` and
   * suppresses Dreamux's default `teammate` MCP channel for confirmed Swarm
   * members (including killed members) even if `swarm-tools` collides on MCP name.
   */
  async handleTeammateIsolation(
    draft: TeammateLaunchDraft,
    concreteName: string,
  ): Promise<void> {
    if (this.lifecycle.stopped) return;
    const owned = await this.store.withStateLock(async () => {
      const state = this.store.currentState();
      if (!state.active) return false;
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
    this.roster.clearWorkerToolsAccepted(concreteName);
    if (this.lifecycle.stopped) return;
    const lookup = await this.store.withStateLock(async () => {
      const state = this.store.currentState();
      if (!state.active) return { kind: 'none' as const };
      const found = Object.values(state.members).find(
        (m) => m.concreteName === concreteName,
      );
      if (found === undefined) return { kind: 'none' as const };
      if (found.killed) return { kind: 'killed' as const };
      return {
        kind: 'active' as const,
        member: structuredClone(found),
        defaultChannel:
          activeTopicChannels(state, found.channels)[0] ?? DEFAULT_CHANNEL,
      };
    });

    if (lookup.kind === 'none') return;
    if (lookup.kind === 'killed') {
      draft.instructions.push(
        'This Swarm worker instance no longer holds Swarm collaboration privileges.',
      );
      return;
    }

    const { member, defaultChannel } = lookup;
    const reportTarget = `@${member.addedBy}`;
    draft.mcpServers.push(
      buildSwarmMcpServer(this, {
        role: 'worker',
        alias: member.alias,
        concreteName: member.concreteName,
      }),
    );
    const channelList = member.channels.map((ch) => `#${ch}`).join(', ');
    draft.instructions.push(
      [
        `You are @${member.alias}, one agent in a Dreamux Swarm on Team ${JSON.stringify(this.deps.team.name)} (added by ${reportTarget}; subscribed channels: ${channelList}; default post channel: #${defaultChannel}).`,
        "Stay strictly within your assigned ownership and files — never edit another worker's files. Verify your work before posting.",
        'Communicate strictly through `post_message` and `read_board` on the Dreamux `swarm` MCP server; ending your turn parks you at zero cost until an `@mention` wakes you.',
        `\`@name\` is a wakeup doorbell, never a CC: on peer-to-peer handoffs (\`author <-> verifier\`), \`@mention\` only the peer(s) who act next, and tag \`${reportTarget}\` only when your final deliverable is ready (\`${reportTarget} [done] <summary>\`), on a blocker/decision, or when no next peer exists.`,
        'Before posting your final `[done]`, you must `kill` any helpers you added that are no longer needed.',
        `Start your final completion post with \`[done]\` after the \`@mention\` (e.g. \`${reportTarget} [done] <summary>\`). Refer to earlier posts by \`#seq\` instead of copy-pasting reports. Post claims, questions, or results only — no greetings or empty acknowledgements. Never reply to \`[stall]\` alerts.`,
        `Your \`agent_runtime\` is ${JSON.stringify(member.agentRuntime)}. Pass it explicitly on \`add\` for helpers using your runtime, or pass the runtime named in your brief. You may call \`swarm\` with \`status\`, \`add\` (helpers report back to @${member.alias}), \`kill\` (only helpers you added), and \`channel\` (\`list\`, \`subscribe\`, \`unsubscribe\` for yourself or your helpers). Report blockers to ${reportTarget} or @${COORDINATOR_ALIAS}.`,
      ].join(' '),
    );
    draft.onAccepted = () => {
      this.roster.markWorkerToolsAccepted(concreteName);
    };
  }

  async setTitle(title: string): Promise<JsonRecord> {
    const trimmed = title.trim();
    if (trimmed === '') {
      throw new SwarmDomainError('title must be a non-empty string');
    }
    await this.store.withStateLock(async () => {
      this.store.currentState().title = trimmed;
      await this.store.saveState();
    });
    return { title: trimmed };
  }

  async status(caller: SwarmCaller): Promise<JsonRecord> {
    return (
      await getSwarmStatusSnapshot(
        { team: this.deps.team, store: this.store },
        caller,
      )
    ).payload;
  }

  addWorkers(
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
    return this.roster.addWorkers(caller, input);
  }

  killWorkers(caller: SwarmCaller, targetName: string): Promise<JsonRecord> {
    return this.roster.killWorkers(caller, targetName);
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
    return manageSwarmChannel(
      this.store,
      this.roster.reservations,
      caller,
      input,
    );
  }

  managePlan(content?: SwarmPlanContent): Promise<JsonRecord> {
    return manageSwarmPlan(
      {
        store: this.store,
        dispatcherId: this.deps.dispatcherId,
        teamId: this.deps.team.id,
        emit: this.deps.emit,
      },
      content,
    );
  }

  postMessage(
    caller: SwarmCaller,
    input: {
      readonly text: string;
      readonly channel?: string | undefined;
    },
  ): Promise<JsonRecord> {
    return postSwarmMessage(this.boardDeps, caller, input);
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
  ): Promise<{ readonly value: JsonRecord; readonly text?: string }> {
    if (input.status === true) {
      return readSwarmStatusTable(
        { team: this.deps.team, store: this.store },
        caller,
      );
    }
    return readSwarmBoard(this.boardDeps, caller, input);
  }
}

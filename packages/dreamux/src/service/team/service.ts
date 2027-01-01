import type {
  AgentRuntimeInterruptOutcome,
  Team,
  TeamLeaderInputOrigin,
  TeamPluginMembersPort,
  TeamPluginMessageInput,
  TeamPluginSubmissionResult,
  TeamSummary,
} from '@excitedjs/dreamux-types';
import { errorInfo, errorMessage } from '@excitedjs/dreamux-utils';

import { ServerShuttingDownError } from '../../platform/errors.js';
import {
  teamCronJobsPath,
  teamMateCollectionDir,
} from '../../platform/paths.js';
import {
  collectShutdownFailure,
  throwShutdownFailures,
} from '../../platform/shutdown-errors.js';
import { runLeaderInputHook } from '../../plugin/hooks.js';
import { toSubmissionResult } from '../agent/admission.js';
import type { UnbuiltAgent } from '../agent/factory.js';
import {
  optionalLifecycleText,
  requireLifecycleText,
} from '../agent/identity.js';
import { TeammateCollection } from '../agent/index.js';
import type { TeamMateMessagingOwner } from '../agent/member-mcp.js';
import type { AgentService } from '../agent/service.js';
import type { TeammateSubmitInput } from '../agent/submission.js';
import type { TurnAdmission } from '../agent/turn.js';
import type { TeamWorkspaceLoan, TeammateOps } from '../agent/types.js';
import {
  unsupportedPreparedCompletion,
  type CompletionInitiator,
  type PreparedCompletionDelivery,
  type PreparedCompletionFact,
} from '../completion-router/index.js';
import { SchedulerService } from '../scheduler/index.js';
import type { SchedulerCommands } from '../scheduler/types.js';
import {
  AGENT_PEER_REMINDER,
  AGENT_TASK_SOURCE,
} from '../submission-sources.js';
import {
  WorkflowService,
  type WorkflowOps,
} from '../workflow-service/index.js';
import { isTeamUnavailable, TeamClosedError } from './errors.js';
import {
  createTeamLeaderAgentForTeam,
  openTeamLeader,
  teamLeaderOptions,
} from './leader.js';
import {
  createTeamPluginHooks,
  createTeamPluginMembersPort,
} from './plugin-port.js';
import { TeamRoster } from './roster.js';
import type { TeamRecordHandle, TeamRecordUpdate } from './store.js';
import { teamSummary } from './team-summary.js';
import {
  teamClosedFact,
  type TeamClosedFact,
  type TeamCollectionOptions,
  type TeamDissolveCommand,
  type TeamDissolveReceipt,
  type TeamRecord,
  type TeamServiceCreateInput,
} from './types.js';
import { closedTeamRecordPatch, TeamWorktree } from './worktree.js';

/**
 * What one Team is built from.
 *
 * Collaborators and shared dispatcher facts only: nothing here reaches back
 * into the collection that constructed the Team. A Team is handed what it
 * needs, does its own work with it, and states what happened by publishing its
 * own terminal fact — so its owner learns of its end without the Team ever
 * calling upward into its owner's lifecycle.
 *
 * The collection binds this Team's root and record and passes its shared
 * collaborators. The actual dispatcher hook object is viewed only through
 * `team` and `teammateLaunch`; the collection alone applies `createTeam`
 * before constructing a Team.
 *
 * Declared here rather than in `types.ts`: it configures this concrete
 * `TeamService`, so it is a constructor-options bag rather than a data type.
 */
export type TeamServiceDeps = Omit<
  TeamCollectionOptions,
  'root' | 'dispatcherHooks'
> & {
  dispatcherHooks: Pick<
    TeamCollectionOptions['dispatcherHooks'],
    'teammateLaunch' | 'team'
  >;
  /**
   * This Team's own root directory, bound by `TeamCollection` when it
   * constructed this service. The TeamLeader's `identity.json`, the Team
   * `record.json`, this Team's cron jobs, and its `teammate/` collection all sit
   * directly under it — the Team never rebuilds the path from ids.
   */
  teamRoot: string;
  /**
   * This Team's own record, not the collection's whole `TeamStore`: the
   * collection is who must read every Team's record (list/status/history, a
   * closed Team's post-dissolve worktree fact) and probe a candidate name
   * without materializing a Team, so it keeps the id-addressable store; this
   * Team writes and reads only through the one record acquired and bound to
   * its own id, and can never reach another Team's by id.
   */
  record: TeamRecordHandle;
};

/**
 * A single team entity (issue #233): holds its own {@link TeamRecord}, *has a*
 * leader {@link AgentService} (Phase 4, at the team root), and OWNS its
 * members' team-scoped {@link TeammateCollection}. It owns every per-team
 * runtime and resource operation, dissolve included, and is the only writer of
 * its own record's lifecycle status. The one exception is the record's
 * post-close worktree fact: `settleTeamWorktreeCleanup` writes that
 * once the Team is closed, after no `TeamService` instance for it is left to.
 * Admin `team_leader` target calls are forwarded to this Team's own collection (no
 * team id — scope is baked in); the leader is never a member row.
 */
export class TeamService implements Team {
  /**
   * This Team's leader, held for the Team's whole life once `createNew` or
   * `rebuild` succeeds — there is no lazy rebuild path left that could ever
   * find this empty again. `null` only in the narrow window before either of
   * those has finished, when a creation that failed before a leader ever
   * became durable is being abandoned; {@link mustLeader} is for every other
   * reader.
   */
  private leader_: AgentService | null = null;
  readonly id: string;
  readonly name: string;
  readonly workspace: string;
  readonly hooks: Team['hooks'];
  readonly members: TeamPluginMembersPort;
  /** The team's OWN members collection (bound to its Team id and workspace).
   * Its concrete class owns the lifecycle methods driven by the team; the PUBLIC
   * surface stays the narrow `teammates` admin ops — never expose internal verbs. */
  private readonly teammateCollection: TeammateCollection;
  private readonly roster: TeamRoster;
  private readonly worktree: TeamWorktree;
  private readonly scheduler_: SchedulerService;
  private readonly workflowService: WorkflowService;
  /**
   * This Team's one dissolve, published the moment it is submitted.
   *
   * It is both the operation and the work fence: while it is here the Team
   * takes no new work and a second submission joins rather than dismantling the
   * same Team twice. The closed record is the one reversible step left:
   * a write that fails clears this fence so dissolve can be asked again, and a
   * write that lands keeps this set forever — every step after it is
   * best-effort cleanup of a Team that is already over.
   */
  private dissolveTask: Promise<void> | null = null;
  /**
   * Everyone holding this Team learns it is over by awaiting this: resolved
   * with {@link TeamClosedFact} once this Team's record is durably `closed`
   * and child teardown has run (succeeded or not) — not at the moment the
   * record write lands, so a host stop in between still finds this Team live.
   * Resolved with `null` if post-handoff creation or rebuild fails without a
   * durable closed record, so plugins still release resources without
   * fabricating a closed timestamp. `TeamCollection` evicts this exact
   * instance off it (`service.closed.then(() => this.evict(...))`).
   */
  readonly closed: Promise<TeamClosedFact | null>;
  private resolveClosed!: (fact: TeamClosedFact | null) => void;

  private constructor(
    private readonly deps: TeamServiceDeps,
    init: { teamId: string; name: string; workspace: TeamWorkspaceLoan },
  ) {
    const { teamId } = init;
    this.id = teamId;
    this.name = init.name;
    this.workspace = init.workspace.runtimeCwd;
    this.hooks = createTeamPluginHooks(deps.log);
    this.closed = new Promise<TeamClosedFact | null>((resolve) => {
      this.resolveClosed = resolve;
    });
    // The leader lives at the Team root itself; its TeamMates live one level
    // below, in this Team's own `teammate/` collection. Every Agent in it
    // belongs to this Team, so its completions go to this Team's leader:
    // ownership decides the recipient, not a field on the producing record.
    this.teammateCollection = new TeammateCollection({
      dispatcherId: deps.dispatcherId,
      teamScope: { id: teamId, workspace: init.workspace },
      config: deps.config,
      agentRuntimeProviders: deps.agentRuntimeProviders,
      worktrees: deps.worktrees,
      root: teamMateCollectionDir(deps.teamRoot),
      names: deps.names,
      agentServiceFactory: deps.agentServiceFactory,
      completionOwner: this,
      messagingOwner: this.memberMessagingOwner(),
      mcp: deps.mcp,
      fence: this,
      teammateLaunch: deps.dispatcherHooks.teammateLaunch,
      log: deps.log,
    });
    this.roster = new TeamRoster({
      teamId,
      record: deps.record,
      coreEvents: deps.coreEvents,
      teammates: this.teammateCollection,
    });
    this.worktree = new TeamWorktree({
      teamId,
      record: deps.record,
      worktrees: deps.worktrees,
      members: this.teammateCollection,
    });
    this.members = createTeamPluginMembersPort(this.teammateCollection);
    this.workflowService = new WorkflowService({
      dispatcherId: deps.dispatcherId,
      teamId,
      teammates: this.teammateCollection,
      completionDelivery: deps.completionDelivery,
      completionOwner: this,
      fence: this,
      log: deps.workflowLog,
    });
    this.scheduler_ = new SchedulerService({
      ownerId: `${deps.dispatcherId}/team/${teamId}`,
      cronJobsPath: teamCronJobsPath(deps.teamRoot),
      fence: this,
      recipient: {
        submitInput: (input) => this.submitInput(input, 'cron'),
      },
      log: deps.log,
    });
  }

  /**
   * Create one Team at this concrete name, or report the name as taken.
   *
   * `null` means a valid Team record already occupies the candidate: nothing
   * was created, no plugin hook ran, and the caller should allocate another
   * name. Every other failure throws.
   *
   * This stops once the record and the leader exist, before anything can start
   * a runtime: the rest of creation is {@link startCreated}, which the owner
   * calls only after it holds this Team, so a host stop can reach the leader
   * whose first turn is starting.
   */
  static async createNew(
    deps: TeamServiceDeps,
    input: TeamServiceCreateInput,
  ): Promise<TeamService | null> {
    const service = new TeamService(deps, {
      teamId: input.teamId,
      name: input.name,
      workspace: input.workspace,
    });
    const identityPrompt = optionalLifecycleText(
      input.identity,
      'TeamLeader identity',
    );
    const leaderName = await deps.names.allocate({
      kind: 'team-leader',
      base: input.teamId,
      teamSlug: input.teamId,
    });
    const published = await deps.record.create({
      dispatcher_id: deps.dispatcherId,
      team_id: input.teamId,
      name: input.name,
      repo_cwd: input.workspace.sourceCwd,
      source_repo: input.workspace.sourceRepo,
      leader_name: leaderName,
      leader_agent_runtime: input.leaderAgentRuntime,
      // The same normalized inputs the leader's own Identity is created from
      // below, so a later recovery recreates the leader this Team accepted.
      leader_identity_prompt: identityPrompt,
      leader_skill_sources: [...(input.skillSources ?? [])],
      runtime_cwd: input.workspace.runtimeCwd,
      worktree: input.workspace.worktree,
      status: 'starting',
      intent: input.intent,
      closed_at: null,
      close_note: null,
      create_request_id: input.createRequest?.requestId ?? null,
      create_payload_hash: input.createRequest?.payloadHash ?? null,
    });
    if (published === null) return null;
    // `deps.record.create` above just published through this Team's own
    // `TransactionalStore`, so `service.mustRecord()` already reflects
    // `published` from this point on. Publish the initial empty-roster state
    // and hand off to plugins only after record publication succeeds so a
    // taken candidate or pre-record failure never leaks a discarded Team.
    service.roster.publishTeamState(published.updated_at);
    deps.dispatcherHooks.team.call(service, { origin: 'create' });
    try {
      // Nothing starts here: the leader's runtime starts inside the first
      // submission that needs it so a provider thread is never opened without
      // the turn that makes it durable.
      service.leader_ = await service.createLeader(published);
      return service;
    } catch (error) {
      return await service.abandonCreated(error);
    }
  }

  /**
   * Finish a creation {@link createNew} published: the initial prompt, the
   * `running` transition, and Workflow and scheduler admission. A failure
   * abandons the creation exactly as a failure inside `createNew` does.
   */
  async startCreated(input: TeamServiceCreateInput): Promise<void> {
    try {
      // Publication may have crossed the host's first shutdown sweep.
      if (this.deps.fence.isClosing()) {
        throw new ServerShuttingDownError(
          `dispatcher '${this.dispatcherId}' is shutting down`,
        );
      }
      await this.worktree.materialize();
      if (input.prompt !== undefined) {
        const completionRecipient = input.deliverCompletionToDispatcher
          ? this.deps.completionOwner.completionRecipient()
          : null;
        const submission = toSubmissionResult(
          await this.submitInput(
            {
              source: AGENT_TASK_SOURCE,
              text: input.prompt,
              ...(input.reminder !== undefined && { reminder: input.reminder }),
              ...(completionRecipient !== null ? { completionRecipient } : {}),
            },
            input.initialInputOrigin,
          ),
        );
        if (submission.status !== 'submitted') {
          const reason =
            submission.status === 'failed' || submission.status === 'ambiguous'
              ? submission.error
              : undefined;
          throw new Error(
            reason ??
              `initial TeamLeader prompt was not admitted (${submission.status})`,
          );
        }
      }
      await this.updateRecord({ status: 'running' });
      await this.startAdmissions();
    } catch (error) {
      await this.abandonCreated(error);
    }
  }

  /**
   * Close a creation that failed after its record was published, and report
   * why.
   *
   * `this.leader_` is whatever this creation attempt already holds: set when
   * `startCreated`'s own post-record steps failed, still `null` when
   * `createNew`'s own leader creation never durably finished. Neither case
   * goes looking for an orphaned identity to adopt — a leader this Team never
   * held a reference to is not this attempt's to close.
   *
   * The closed write runs first, then {@link destroyChildren}, then `closed`
   * resolves unconditionally so plugins holding this Team from
   * `dispatcher.hooks.team` release their state even if the closed-record
   * write failed. Only the durable closed record may authorize physical
   * checkout reclaim.
   */
  private async abandonCreated(error: unknown): Promise<never> {
    const note = 'Team creation failed';
    const failures: unknown[] = [error];
    let closed = false;
    await collectShutdownFailure(failures, async () => {
      await this.updateRecord(
        closedTeamRecordPatch(this.mustRecord(), note, false),
      );
      closed = true;
    });
    await collectShutdownFailure(failures, () => this.destroyChildren(note));
    if (closed) {
      this.closeFromRecord();
      await collectShutdownFailure(failures, () =>
        this.worktree.reclaimAll(false),
      );
    } else {
      this.retireUnclosed();
    }
    if (failures.length === 1) throw error;
    throw new AggregateError(
      failures,
      `Team ${JSON.stringify(this.id)} creation failed and cleanup did not converge`,
    );
  }

  /**
   * Rebuild one Team from its record.
   *
   * An aligned leader identity at the Team root is restored without rewriting
   * it. If no usable aligned identity exists, the Agent layer reconstructs
   * the leader from this Team record's creation inputs. A Team that is
   * already closed never reaches here — its owner answers from the record.
   */
  static async rebuild(
    deps: TeamServiceDeps,
    record: TeamRecord,
  ): Promise<TeamService> {
    const service = new TeamService(deps, {
      teamId: record.team_id,
      name: record.name,
      workspace: {
        sourceCwd: record.repo_cwd,
        sourceRepo: record.source_repo,
        runtimeCwd: record.runtime_cwd,
      },
    });
    // Complete durable recovery (members, leader lookup, and Workflow
    // reconciliation) before invoking `dispatcher.hooks.team` so a recovery
    // failure never leaves plugins holding a discarded Team or leaked timer.
    await service.roster.seedMembers();
    const opened = await openTeamLeader(
      {
        teamId: service.id,
        teamRoot: deps.teamRoot,
        agentServiceFactory: deps.agentServiceFactory,
      },
      record,
    );
    await service.workflowService.recover();
    deps.dispatcherHooks.team.call(service, { origin: 'rebuild' });
    try {
      if (opened === null) {
        service.leader_ = await service.createLeader(record);
      } else {
        service.roster.remember(
          opened.identity.name,
          'team_leader',
          opened.identity.status,
        );
        service.leader_ = await service.buildLeader(opened);
      }
    } catch (error) {
      service.retireUnclosed();
      throw error;
    }
    return service;
  }

  get scheduler(): SchedulerCommands {
    return this.scheduler_;
  }

  /**
   * Admit one leader-tool operation at its former owner-lookup point.
   * A live leader lease can outlast dispatcher admission or the Team's closed
   * write while earlier children stop. Check dispatcher admission, then the
   * durable closed fact, as the addressed collection lookups do. Dissolving
   * before that write is checked by the child's ordinary Team fence, not by
   * this access operation.
   */
  admitLeaderTools<T>(operation: () => Promise<T>): Promise<T> {
    return this.deps.fence.admit(async () => {
      if (this.mustRecord().status === 'closed') {
        throw new TeamClosedError(`Team ${JSON.stringify(this.id)} is closed`);
      }
      return operation();
    });
  }

  get workflows(): WorkflowOps {
    return this.workflowService;
  }

  /** This Team's members, including spawn into its fixed shared workspace. */
  get teammates(): TeammateOps {
    return this.teammateCollection;
  }

  get dispatcherId(): string {
    return this.mustRecord().dispatcher_id;
  }

  async status(): Promise<TeamSummary> {
    return teamSummary(
      this.mustRecord(),
      this.mustLeader().status(),
      await this.teammateCollection.count(),
    );
  }

  /**
   * Run one caller operation inside this Team's work fence.
   *
   * From the moment a dissolve raises the fence, and permanently once this Team
   * is durably closed, the Team takes no new work. Dissolve is a
   * stop-and-reclaim rather than a drain. Children then enter dispatcher admission.
   */
  async admit<T>(task: () => Promise<T>): Promise<T> {
    this.assertOpen();
    return this.deps.fence.admit(task);
  }

  async admitTeam<T>(task: () => Promise<T>): Promise<T> {
    this.assertOpen();
    return task();
  }

  assertOpen(): void {
    if (this.dissolveTask !== null) {
      throw new TeamClosedError(`Team ${JSON.stringify(this.id)} is closing`);
    }
    if (this.mustRecord().status === 'closed') {
      throw new TeamClosedError(`Team ${JSON.stringify(this.id)} is closed`);
    }
  }

  isClosing(): boolean {
    return this.dissolveTask !== null || this.deps.fence.isClosing();
  }

  /**
   * Submit this Team's dissolve.
   *
   * The answer is the submission, not the outcome. For a non-forced dissolve,
   * the one read that can refuse the whole operation runs before that answer;
   * once it passes, this Team owns the background write-closed, destroy, and
   * reclaim. Once its entry admits the request, a second submission joins the
   * first rather than dismantling the same Team twice.
   */
  async dissolve(input: TeamDissolveCommand): Promise<TeamDissolveReceipt> {
    const note = requireLifecycleText(input.note, 'Team dissolve note');
    if (this.dissolveTask !== null) return this.dissolveReceipt();
    // An admitted leader call can outlive failed initial construction while
    // awaiting this precheck. Hold its captured owner through that await and
    // hand the same hold to the accepted task.
    const record = this.deps.record.retain();
    try {
      if (!input.force) {
        await this.worktree.assertCleanForDissolve();
      }
    } catch (error) {
      await record.release();
      if (this.dissolveTask !== null) return this.dissolveReceipt();
      throw error;
    }
    if (this.dissolveTask !== null) {
      await record.release();
      return this.dissolveReceipt();
    }
    // Published before it runs, so the fence is up from this moment and no
    // caller sees a Team that still looks open.
    const task = Promise.resolve()
      .then(() => this.runDissolve({ ...input, note }))
      .finally(() => record.release());
    this.dissolveTask = task;
    void task.catch(() => {});
    return this.dissolveReceipt();
  }

  private dissolveReceipt(): TeamDissolveReceipt {
    return { accepted: true, team_name: this.id, status: 'submitted' };
  }

  /**
   * Write closed, then destroy every child and reclaim the worktree — the
   * whole dissolve, behind the receipt.
   */
  private async runDissolve(input: TeamDissolveCommand): Promise<void> {
    await this.worktree.cancelMaterialize();
    try {
      await this.updateRecord(
        closedTeamRecordPatch(this.mustRecord(), input.note, input.force),
      );
    } catch (error) {
      this.dissolveTask = null;
      this.logDissolveError(
        'Team dissolve failed to prepare or commit its closed record',
        error,
      );
      throw error;
    }
    try {
      await this.destroyChildren(input.note);
    } catch (error) {
      this.logDissolveError('Team dissolve did not converge', error);
    }
    this.closeFromRecord();
    try {
      await this.worktree.reclaimAll(input.force);
    } catch (error) {
      this.logDissolveError('Team managed worktree cleanup failed', error);
    }
  }

  private logDissolveError(message: string, error: unknown): void {
    this.deps.log.error(
      {
        dispatcher_id: this.deps.dispatcherId,
        team_id: this.id,
        err: errorInfo(error),
      },
      message,
    );
  }

  /**
   * Destroy every resource this Team holds, once its own closed record
   * already makes it unreachable: Workflows first, then the scheduler's own
   * store, then every member through the collection's `closeAll`, then the
   * leader. Every step is attempted and its failure collected.
   */
  private async destroyChildren(note: string): Promise<void> {
    const failures: unknown[] = [];
    await collectShutdownFailure(failures, () =>
      this.workflowService.stopAll(),
    );
    await collectShutdownFailure(failures, () => this.scheduler_.destroy());
    await collectShutdownFailure(failures, () =>
      this.teammateCollection.closeAll(note),
    );
    const leader = this.leader_;
    if (leader !== null) {
      await collectShutdownFailure(failures, async () => {
        await leader.close({ note });
      });
    }
    throwShutdownFailures(
      failures,
      `Team ${JSON.stringify(this.id)} resources did not close`,
    );
  }

  /**
   * Give back the runtime authority this Team holds, without closing it.
   * Only Agents this process actually materialized are reached.
   */
  async stopForHost(): Promise<void> {
    await this.worktree.cancelMaterialize();
    const leader = this.leader_;
    const failures: unknown[] = [];
    await collectShutdownFailure(failures, () =>
      this.workflowService.stopAll(),
    );
    await collectShutdownFailure(failures, () =>
      this.teammateCollection.stop(),
    );
    if (leader !== null) {
      await collectShutdownFailure(failures, () => leader.stopForHost());
    }
    await collectShutdownFailure(failures, () => this.deps.record.drain());
    throwShutdownFailures(
      failures,
      `multiple runtimes in Team ${JSON.stringify(this.id)} failed to stop`,
    );
  }

  /**
   * Submit one turn to this Team's TeamLeader.
   *
   * This is the Team's single leader-submission entry. `team.hooks.leaderInput`
   * runs via `launchRefresh.shouldRefresh()` inside `AgentService`'s duplicate
   * admission ledger, so duplicate `sourceId` deliveries and closing Teams
   * never invoke plugin input hooks or request a launch refresh.
   */
  async submitInput(
    input: TeammateSubmitInput,
    origin: TeamLeaderInputOrigin = 'dispatcher',
  ): Promise<TurnAdmission> {
    return this.admitTeam(async () => {
      await this.worktree.materialize();
      this.assertOpen();
      const admission = await this.mustLeader().submitInput(input, {
        launchRefresh: {
          shouldRefresh: async () => {
            this.assertOpen();
            const { refreshLaunch } = await runLeaderInputHook(
              this.hooks.leaderInput,
              { origin, text: input.text },
            );
            this.assertOpen();
            return refreshLaunch;
          },
          compose: async () =>
            this.isClosing() || this.mustRecord().status === 'closed'
              ? null
              : teamLeaderOptions(
                  this.leaderOptionDeps(),
                  this.mustLeader().current(),
                ),
        },
      });
      if (
        admission.status === 'submitted' &&
        this.mustRecord().status === 'starting'
      ) {
        await this.updateRecord({ status: 'running' });
      }
      return admission;
    });
  }

  leaderBusy(): boolean {
    return this.worktree.isMaterializing || (this.leader_?.isBusy() ?? false);
  }

  async submitLeader(
    input: TeamPluginMessageInput,
  ): Promise<TeamPluginSubmissionResult> {
    const admission = await this.admit(() =>
      this.submitInput(
        {
          source: AGENT_TASK_SOURCE,
          text: input.text,
          reminder: AGENT_PEER_REMINDER,
          ...(input.attrs !== undefined ? { attrs: input.attrs } : {}),
          ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
        },
        'plugin',
      ),
    );
    return toSubmissionResult(admission);
  }

  /**
   * Send a peer message from this Team's leader to its owning Dispatcher.
   *
   * Crosses each owner's admission fence exactly once: `admitTeam` verifies
   * this Team is neither dissolving nor closed, and `dispatcherRecipient`
   * enters the owning Dispatcher's work fence inside `submitInput`.
   */
  reportToDispatcher(prompt: string): Promise<TurnAdmission> {
    return this.admitTeam(() => {
      const record = this.mustRecord();
      return this.deps.dispatcherRecipient.submitInput({
        source: AGENT_TASK_SOURCE,
        text: prompt,
        reminder: AGENT_PEER_REMINDER,
        attrs: {
          from: record.leader_name,
          team: this.id,
        },
        notice: {
          kind: 'teammate_message',
          producer: record.leader_name,
        },
      });
    });
  }

  /** Interrupt the TeamLeader's owned runtime without starting a dormant one. */
  interruptLeader(): Promise<AgentRuntimeInterruptOutcome> {
    return this.admitTeam(() => this.mustLeader().interrupt());
  }

  /**
   * Open this Team's admissions: resume accepting Workflow runs and arm the
   * scheduler. Both steps are idempotent.
   */
  async startAdmissions(): Promise<void> {
    await this.workflowService.start();
    await this.scheduler_.start();
  }

  /** Close this Team's admissions: stop accepting Workflow runs and disarm the scheduler. */
  stopAdmissions(): void {
    this.workflowService.requestStopAll();
    this.scheduler_.stop();
  }

  private memberMessagingOwner(): TeamMateMessagingOwner {
    const self = this;
    return {
      get teammates() {
        return self.teammateCollection;
      },
      memberOwner: () => self.memberOwner(),
      submitInput: (input) => self.submitInput(input, 'member'),
    };
  }

  private async createLeader(record: TeamRecord): Promise<AgentService> {
    const unbuilt = await createTeamLeaderAgentForTeam(
      {
        teamId: this.id,
        teamRoot: this.deps.teamRoot,
        agentServiceFactory: this.deps.agentServiceFactory,
      },
      record,
    );
    this.roster.publish(unbuilt.identity, 'team_leader');
    return this.buildLeader(unbuilt);
  }

  private leaderOptionDeps() {
    return {
      team: this,
      workspace: this.mustRecord().worktree,
      mcp: this.deps.mcp,
      fence: this.deps.fence,
    };
  }

  private async buildLeader(unbuilt: UnbuiltAgent): Promise<AgentService> {
    const { options, commitAccepted } = await teamLeaderOptions(
      this.leaderOptionDeps(),
      unbuilt.identity,
    );
    const leader = unbuilt.build(options);
    leader.events.on('session.title.changed', (title) => {
      // Enqueue before returning to the runtime so receipt order is write order.
      void this.updateRecord({ intent: title }).catch((error: unknown) => {
        this.deps.log.error(
          { team_id: this.id, error: errorMessage(error) },
          'failed to persist Team intent from session title',
        );
      });
    });
    this.roster.observeLeader(leader);
    commitAccepted();
    return leader;
  }

  /**
   * The one place this Team's durable record is written.
   *
   * Publishes only the aggregate's status transition; the `closed` fact itself
   * is resolved separately ({@link closeFromRecord}) after child teardown.
   */
  private async updateRecord(patch: TeamRecordUpdate): Promise<TeamRecord> {
    const previous = this.mustRecord();
    const updated = await this.deps.record.update(patch);
    if (patch.status === updated.status && previous.status !== updated.status) {
      this.roster.publishTeamState(updated.updated_at);
    }
    return updated;
  }

  private mustRecord(): TeamRecord {
    const current = this.deps.record.current;
    if (current === null)
      throw new Error(`Team ${JSON.stringify(this.id)} is not booted`);
    return current;
  }

  /**
   * Resolve {@link closed} with {@link TeamClosedFact} once this Team's
   * durable closed record has landed and child teardown has run.
   */
  private closeFromRecord(): void {
    this.resolveClosed(teamClosedFact(this.mustRecord()));
  }

  /**
   * Resolve {@link closed} with `null` when discarding an unclosed instance
   * after post-handoff creation or rebuild fails, without fabricating a
   * closed timestamp on a record that is not durably closed.
   */
  private retireUnclosed(): void {
    this.resolveClosed(null);
  }

  /** This Team's leader, held for the Team's whole life once constructed. */
  private mustLeader(): AgentService {
    if (this.leader_ === null) {
      throw new Error(`Team ${JSON.stringify(this.id)} has no leader`);
    }
    return this.leader_;
  }

  /** The leader this Team holds, for reading only. */
  leaderForRead(): Pick<AgentService, 'current' | 'runningLaunch'> {
    return this.mustLeader();
  }

  /** One Team's leader as a fenced completion recipient. */
  completionRecipient(): CompletionInitiator {
    return this;
  }

  /** Read lazily: collection construction precedes leader-name allocation. */
  memberOwner(): { name: string; role: string; status: string } {
    return {
      name: this.mustRecord().leader_name,
      role: 'TeamLeader',
      status: this.mustLeader().status().status,
    };
  }

  async prepareCompletion(
    completion: PreparedCompletionFact,
  ): Promise<PreparedCompletionDelivery> {
    const unavailable = 'Team is closing or unavailable';
    let prepared: PreparedCompletionDelivery;
    try {
      prepared = await this.admitTeam(() =>
        this.mustLeader().prepareCompletion(completion),
      );
    } catch (error) {
      if (isTeamUnavailable(error)) {
        return unsupportedPreparedCompletion(unavailable);
      }
      throw error;
    }
    return Object.freeze({
      submit: async () => {
        try {
          return await this.admitTeam(() => prepared.submit());
        } catch (error) {
          if (isTeamUnavailable(error)) {
            return { status: 'unsupported' as const, reason: unavailable };
          }
          throw error;
        }
      },
    });
  }
}

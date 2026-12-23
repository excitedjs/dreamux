import type { DreamuxLogger, LaunchDraft } from '@excitedjs/dreamux-types';
import { EventEmitter } from 'node:events';
import type { AsyncSeriesHook } from 'tapable';
import type { WorkAdmission } from '../../platform/work-fence.js';

import type { AgentRuntimeProviderCatalog } from '../../agent-runtime/catalog.js';
import { defaultAgentRuntime } from '../../config/config.js';
import type { ConfigReader } from '../../config/service.js';
import { ServerShuttingDownError } from '../../platform/errors.js';
import {
  clampHistoryLimit,
  decodeCursor,
  encodeCursor,
} from '../../platform/history-page.js';
import { InFlightWork } from '../../platform/in-flight-work.js';
import {
  collectShutdownFailure,
  throwShutdownFailures,
} from '../../platform/shutdown-errors.js';
import { composeLaunchDraft } from '../../plugin/hooks.js';
import type { CompletionOwner } from '../completion-router/index.js';
import {
  AGENT_TASK_SOURCE,
  taskReminderForCaller,
} from '../submission-sources.js';
import type {
  BlockedMemberWorktree,
  WorktreeManager,
} from '../worktree/manager.js';
import { resolveSpawnWorkspace } from '../worktree/workspaces.js';
import { readAgentActivity } from './activity.js';
import { toSubmissionResult } from './admission.js';
import { teamMateNotFound } from './errors.js';
import type { AgentServiceFactory, UnbuiltAgent } from './factory.js';
import { createTeamMateMcpDelegate } from './mcp.js';
import type { TeamMateMessagingOwner } from './member-mcp.js';
import {
  optionalLifecycleText,
  requireLifecycleText,
  validateAgentEntityName,
  type AgentEntityCapabilities,
  type AgentEntityCloseResult,
  type AgentEntityHistoryQuery,
  type AgentEntityHistoryResult,
  type AgentEntityIdentity,
  type AgentEntityLastQuery,
  type AgentEntityLastResult,
  type AgentEntityRecordRow,
  type AgentEntityRuntimeStatus,
  type AgentEntitySendResult,
  type AgentEntitySpawnResult,
} from './identity.js';
import { matchesRecordQuery, toRecordRow, toStatus } from './records.js';
import { childAgentRuntimeId } from './runtime-id.js';
import type {
  CreateLockedTeammateOptions,
  LockedTeammate,
  TeammateServiceOptions,
  TeammateAgentMcp,
} from './service-types.js';
import { AgentService } from './service.js';
import { AgentEntityCollectionStore, type AgentNameRegistry } from './store.js';
import { teammateSystemPromptOptions } from './system-prompt.js';
import type {
  CloseTeamMateInput,
  SendTeamMateInput,
  SpawnTeamMateInput,
  TeamWorkspaceLoan,
  TeammateOps,
} from './types.js';

export interface TeammateCollectionOptions {
  dispatcherId: string;
  /** The Team this Collection belongs to, or `null` for the dispatcher's own. */
  teamScope: { id: string; workspace: TeamWorkspaceLoan } | null;
  config: ConfigReader;
  agentRuntimeProviders: AgentRuntimeProviderCatalog;
  worktrees: WorktreeManager;
  /**
   * The `teammate/` collection root this Collection is bound to. It appends
   * only the concrete TeamMate name to it — it never learns whether that root
   * sits under the dispatcher or under a Team — and builds its own
   * `AgentEntityCollectionStore` from it; nothing outside the agent module
   * constructs that store.
   */
  root: string;
  /** The dispatcher-global name namespace; agent names stay dispatcher-unique. */
  names: AgentNameRegistry;
  agentServiceFactory: AgentServiceFactory;
  /**
   * Every public verb enters this owner. Dispatcher members receive its work
   * fence; Team members receive the Team, which checks itself before admitting
   * dispatcher work. Construction also reads `isClosing` after awaited work
   * so an already-admitted call cannot launch behind the owner's close.
   */
  fence: WorkAdmission;
  /** The owner supplies the recipient at spawn/send's original query point. */
  completionOwner: CompletionOwner;
  /** Actual conversational owner and MCP launch primitives, shared by both scopes. */
  messagingOwner: TeamMateMessagingOwner;
  mcp: Pick<TeammateAgentMcp, 'leases' | 'adminSocketPath'>;
  /**
   * The owning Dispatcher's `teammateLaunch` hook, run once per Agent
   * construction for every TeamMate this collection builds — spawn, reopen,
   * and `createLocked` alike. Required, like the fence:
   * every owner already supplies one, dispatcher-root or Team-scoped.
   */
  teammateLaunch: AsyncSeriesHook<
    [LaunchDraft, Readonly<{ teamId: string | null }>]
  >;
  log: DreamuxLogger;
}

/**
 * A closed record that has not been reopened.
 *
 * Reopening (`reopenFrom`) opens a fresh `AgentService` from the same
 * directory through `AgentServiceFactory.open`, which binds and loads its own
 * store — there is no store instance to carry forward from the read that
 * found this record closed.
 */
interface ClosedTeamMateRecord {
  readonly identity: AgentEntityIdentity;
}

/**
 * The live TeamMate, or the durable record that already settled it. A closed
 * record is answered as itself rather than constructed: `close` is already done
 * when it reads one, and `send` — the one verb that reopens — is the only
 * caller that turns it back into an entity.
 */
type ResolvedTeamMate = AgentService | ClosedTeamMateRecord;

/** Scoped construction, cache, subscription, and read owner for TeamMates. */
export class TeammateCollection implements TeammateOps {
  readonly events = new EventEmitter<{ state: [AgentEntityIdentity] }>();
  private readonly dispatcherId: string;
  private readonly teamScope: string | null;
  private readonly store: AgentEntityCollectionStore;
  private readonly worktrees: WorktreeManager;
  private readonly entities = new Map<string, AgentService>();
  private readonly materializations = new Map<
    string,
    Promise<ResolvedTeamMate>
  >();
  /**
   * TeamMates being built for a `send` that has not reopened them yet, keyed
   * by name to the in-flight build promise rather than to the entity itself
   * (opening one is `async`, so building one can no longer register itself
   * into the map synchronously). An entry is held for its owning `send`
   * call's whole span — the build and
   * the send together, exactly as long as the map held the entity itself
   * before — and is removed by that same call, by promise identity, once it
   * settles either way; see {@link reopenFrom} and {@link sendReopened}.
   *
   * They are nobody's until that send succeeds, so they cannot live in
   * {@link entities} — but a second send must still find the one already
   * reopening rather than start a second runtime for the same Agent, and `last`
   * must find the running generation the reopen is about to publish.
   */
  private readonly reopening = new Map<string, Promise<AgentService>>();
  /**
   * Counts only `createFreshEntity`'s `AgentNameRegistry.allocate()` call —
   * the one real disk I/O between an admitted `spawn`/`createLocked` and its
   * build registering into {@link materializations} below. Deliberately not
   * the whole `spawn`/`send`/`createLocked` call: those go on to start a
   * runtime with no timeout of its own (a `thread/start` RPC), and a
   * `stop()` sweep — the thing that would unblock a runtime stuck there — must
   * never wait on that same call to finish first (see
   * `dispatcher-service/lifecycle.ts`'s two-pass sweep for the same hazard). A
   * `destroy()`/`stop()` sweep joins only this narrow window before it
   * snapshots {@link materializations}, so a call admitted a moment before a
   * dissolve fenced this collection has always finished registering (never
   * necessarily finished running) by the time the sweep's snapshot runs.
   */
  private readonly inFlight = new InFlightWork();

  constructor(private readonly opts: TeammateCollectionOptions) {
    this.dispatcherId = opts.dispatcherId;
    this.teamScope = opts.teamScope?.id ?? null;
    this.worktrees = opts.worktrees;
    this.store = new AgentEntityCollectionStore({
      root: opts.root,
      dispatcherId: opts.dispatcherId,
      log: opts.log,
    });
  }

  spawn(input: SpawnTeamMateInput): Promise<AgentEntitySpawnResult> {
    return this.opts.fence.admit(() => this.spawnAdmitted(input));
  }

  private async spawnAdmitted(
    input: SpawnTeamMateInput,
  ): Promise<AgentEntitySpawnResult> {
    const entity = await this.createFreshEntity(input, true);
    try {
      const recipient = this.opts.completionOwner.completionRecipient();
      const callerKind = this.teamScope === null ? 'dispatcher' : 'team_leader';
      const submission = await entity.submitInput({
        source: AGENT_TASK_SOURCE,
        text: input.prompt,
        reminder: input.reminder ?? taskReminderForCaller(callerKind),
        ...(recipient !== undefined ? { completionRecipient: recipient } : {}),
      });
      return {
        teammate: entity.status(),
        ...toSubmissionResult(submission),
      };
    } catch (error) {
      await this.closeAfterFailedCreation(entity);
      throw error;
    }
  }

  async createLocked(
    input: SpawnTeamMateInput,
    options: CreateLockedTeammateOptions = {},
  ): Promise<LockedTeammate> {
    return this.opts.fence.admit(async () => {
      // No capability gate: every provider must honor the session-bound output
      // schema, so an unsupported-feature pre-check has nothing left to check.

      // The lock is taken inside the build, before the entity is published, and
      // the build can still fail after that (the owner is closing as the entity
      // registers). The caller never receives a handle from a failed call, so
      // the build itself releases the lock before it reports the failure: a
      // release that ran after the failed materialization left the collection's
      // in-flight set could be missed by a concurrent sweep, which would then
      // find the published entity still locked ("is locked"). Ownership of the
      // lock passes to the caller only when the build succeeds.
      let handle: LockedTeammate | undefined;
      await this.createFreshEntity(input, false, options, (entity) => {
        const locked = entity.lock();
        handle = locked;
        return () => locked.unlock();
      });
      // The hook assigns before the build can resolve; the compiler cannot see
      // an assignment made inside a callback.
      return handle!;
    });
  }

  /**
   * Send to one TeamMate, reopening it if it was closed.
   *
   * The one operation that may bring a closed TeamMate back, and the reason a
   * closed record is otherwise never constructed: it reopens the Agent in the
   * same call, so what enters this collection is a live entity rather than a
   * terminal one.
   */
  send(input: SendTeamMateInput): Promise<AgentEntitySendResult> {
    return this.opts.fence.admit(() => this.sendAdmitted(input));
  }

  private async sendAdmitted(
    input: SendTeamMateInput,
  ): Promise<AgentEntitySendResult> {
    const resolved = await this.resolveEntity(input.name);
    return resolved instanceof AgentService
      ? this.sendResolved(resolved, input)
      : this.sendReopened(resolved, input);
  }

  /**
   * Send to a TeamMate reopened from a closed record.
   *
   * `reopenFrom` registers this reopen's build promise into {@link reopening}
   * before anything here is awaited, so a second send arriving before this
   * one finishes joins it (through `resolveEntity` → `materializeEntity`)
   * instead of starting a second runtime. The entry is held for this call's
   * whole span — the build and the send together, matching how long the map
   * held the entity itself before this was a promise map — and is removed
   * here, by promise identity, once this call settles either way. A
   * concurrent joiner resolves to the same already-built entity and takes
   * the plain `sendResolved` branch above, never touching this map itself.
   */
  private async sendReopened(
    resolved: ClosedTeamMateRecord,
    input: SendTeamMateInput,
  ): Promise<AgentEntitySendResult> {
    const name = resolved.identity.name;
    const build = this.reopenFrom(resolved);
    try {
      return await this.sendResolved(await build, input);
    } finally {
      if (this.reopening.get(name) === build) this.reopening.delete(name);
    }
  }

  /**
   * Build (or join an in-flight build of) the entity behind a closed record.
   * Registered before anything is awaited, so a second send finds the Agent
   * already reopening rather than starting a second runtime.
   * `selfCloseIfClosing`'s check-and-throw runs inside the build itself
   * (`buildReopened`), after the entity exists, so its throw rejects the
   * registered promise instead of throwing synchronously out of this
   * function.
   */
  private reopenFrom(resolved: ClosedTeamMateRecord): Promise<AgentService> {
    const name = resolved.identity.name;
    const existing = this.reopening.get(name);
    if (existing !== undefined) return existing;
    const build = this.buildReopened(name);
    this.reopening.set(name, build);
    return build;
  }

  private async buildReopened(name: string): Promise<AgentService> {
    const entity = await this.openEntity(name);
    if (entity === null) throw teamMateNotFound(name);
    this.selfCloseIfClosing(entity);
    return entity;
  }

  private async sendResolved(
    entity: AgentService,
    input: SendTeamMateInput,
  ): Promise<AgentEntitySendResult> {
    // The note comes from the caller: one `send` carries every direction, and
    // only the caller knows which one this is.
    const result = await entity.send({
      source: AGENT_TASK_SOURCE,
      text: input.prompt,
      ...(input.reminder !== undefined ? { reminder: input.reminder } : {}),
      intent: input.intent,
      ...(input.attrs !== undefined ? { attrs: input.attrs } : {}),
      completionRecipient: this.opts.completionOwner.completionRecipient(),
    });
    // Cached only now: a reopen that failed leaves nothing behind, so a
    // closed TeamMate never occupies the live collection as the closed thing
    // it was.
    this.publish(entity);
    return result;
  }

  /**
   * Close one TeamMate.
   *
   * A TeamMate that is already closed is answered from its record: closing what
   * is already history constructs nothing.
   */
  close(input: CloseTeamMateInput): Promise<AgentEntityCloseResult> {
    return this.opts.fence.admit(() => this.closeAdmitted(input));
  }

  private async closeAdmitted(
    input: CloseTeamMateInput,
  ): Promise<AgentEntityCloseResult> {
    const name = validateAgentEntityName(input.name);
    const note = requireLifecycleText(input.note, 'TeamMate close note');
    // One record read decides, so a close that lost the race to a concurrent
    // one reads the committed record here and answers from it: closing what is
    // already history constructs nothing.
    const resolved = await this.resolveEntity(name);
    return resolved instanceof AgentService
      ? resolved.close({ note })
      : { teammate: toStatus(resolved.identity, null) };
  }

  /** Occupied member directories include closed and unreadable identities. */
  async count(): Promise<number> {
    return (await this.store.names()).length;
  }

  list(): Promise<AgentEntityRuntimeStatus[]> {
    return this.opts.fence.admit(() => this.memberStatuses());
  }

  /**
   * This collection's own unfenced read of its current members' status.
   *
   * For the owner's internal use — a Team reads its own roster this way while
   * seeding its own aggregate state (`TeamService.seed()`) — never for a
   * caller reaching the `TeammateOps.list()` verb above, which gates on
   * the owner fence the same as every other verb. An owner reading its own
   * children does not cross the collection's admission boundary a second
   * time.
   */
  async memberStatuses(): Promise<AgentEntityRuntimeStatus[]> {
    return (await this.rosterList()).map((identity) => {
      const entity = this.liveEntity(identity.name);
      return entity?.status() ?? toStatus(identity, null);
    });
  }

  status(name: string): Promise<AgentEntityRuntimeStatus> {
    return this.opts.fence.admit(() => this.statusAdmitted(name));
  }

  private async statusAdmitted(
    name: string,
  ): Promise<AgentEntityRuntimeStatus> {
    const identity = await this.mustIdentity(validateAgentEntityName(name));
    return this.liveEntity(identity.name)?.status() ?? toStatus(identity, null);
  }

  history(input: AgentEntityHistoryQuery): Promise<AgentEntityHistoryResult> {
    return this.opts.fence.admit(() => this.historyAdmitted(input));
  }

  private async historyAdmitted(
    input: AgentEntityHistoryQuery,
  ): Promise<AgentEntityHistoryResult> {
    const rows: AgentEntityRecordRow[] = [];
    for (const identity of await this.rosterList()) {
      const entity = this.liveEntity(identity.name);
      const row = entity?.historyRow() ?? toRecordRow(identity, null);
      if (matchesRecordQuery(row, input)) rows.push(row);
    }
    rows.sort(
      (a, b) => b.updated_at - a.updated_at || a.name.localeCompare(b.name),
    );
    const start = input.cursor !== undefined ? decodeCursor(input.cursor) : 0;
    const limit = clampHistoryLimit(input.limit);
    const items = rows.slice(start, start + limit);
    const next = start + items.length;
    return {
      items,
      next_cursor: next < rows.length ? encodeCursor(next) : null,
    };
  }

  last(
    name: string,
    query: number | AgentEntityLastQuery = {},
  ): Promise<AgentEntityLastResult> {
    return this.opts.fence.admit(() => this.lastAdmitted(name, query));
  }

  private async lastAdmitted(
    name: string,
    query: number | AgentEntityLastQuery,
  ): Promise<AgentEntityLastResult> {
    const stored = await this.mustIdentity(validateAgentEntityName(name));
    let entity = this.liveEntity(stored.name);
    if (entity === null) {
      // A TeamMate reopened from a closed record runs its runtime before its
      // first send returns and publishes it, so it is held by `reopening`, not
      // by the Map. The build settles before any launch, so waiting for it is
      // short; a failed reopen left no entity and the stored record answers.
      entity =
        (await this.reopening.get(stored.name)?.catch(() => null)) ?? null;
    }
    // No await between these two reads: only the running generation can
    // publish a session id, so an identity and a launch taken at one instant
    // name the same generation. An await between them could pair a session
    // with the next generation's provider and config.
    const identity = entity?.current() ?? stored;
    const activity = await readAgentActivity({
      config: this.opts.config.current(),
      providers: this.opts.agentRuntimeProviders,
      identity,
      running: entity?.runningLaunch() ?? null,
      query: typeof query === 'number' ? { limit: query } : query,
      log: this.opts.log,
    });
    return {
      teammate: entity?.status() ?? toStatus(identity, null),
      requested_records: activity.requestedRecords,
      returned_records: activity.records.length,
      transcript_path: activity.transcriptPath,
      records: activity.records,
      next_cursor: activity.nextCursor,
      truncated: activity.truncated,
    };
  }

  getCapabilities(): Promise<AgentEntityCapabilities> {
    return this.opts.fence.admit(() =>
      Promise.resolve(this.getCapabilitiesAdmitted()),
    );
  }

  private getCapabilitiesAdmitted(): AgentEntityCapabilities {
    return {
      agent_runtimes: Object.entries(this.opts.config.current().agents).map(
        ([id, agent]) => ({
          id,
          ...(agent.description !== undefined
            ? { description: agent.description }
            : {}),
          ...(agent.tags?.length ? { tags: [...agent.tags] } : {}),
        }),
      ),
    };
  }

  /** Narrow containment query; callers invoke entity capabilities themselves. */
  materializedEntities(): readonly AgentService[] {
    return [...this.entities.values()].filter((entity) => !entity.isRetired());
  }

  /**
   * Stop every member runtime this collection holds, releasing runtime
   * authority without closing anything.
   *
   * Scope-neutral: a host stop and the runtime-release phase of a Team
   * dissolve want the same thing from this collection, so there is one verb
   * for both instead of two identical bodies differing only in their error
   * message.
   */
  async stop(): Promise<void> {
    const failures: unknown[] = [];
    for (const member of await this.heldMembers()) {
      await collectShutdownFailure(failures, () => member.stopForHost());
    }
    throwShutdownFailures(
      failures,
      `${this.scopeLabel()} member runtimes did not stop`,
    );
  }

  /**
   * Destroy every member of a dissolving Team. Team-scoped only.
   *
   * A member is one of two kinds, and each is destroyed as what it is. One
   * this process holds is closed through its own entity (`AgentService.close`
   * already stops its runtime, drains, and converges before it writes closed),
   * so its terminal is published exactly as in any other close — that is what
   * keeps a dissolve from leaving a child process burning tokens behind a
   * Team that no longer exists. One that exists only as a record has no
   * runtime this process could be holding: it is marked closed at rest
   * through the factory's UnbuiltAgent.close handle without constructing an
   * AgentService or acquiring runtime resources.
   *
   * Held members are excluded from the record pass by identity rather than by
   * the status they ended up with, so a member whose close failed surfaces as
   * that failure instead of being declared closed with a runtime still live.
   */
  async destroy(note: string, options: { force: boolean }): Promise<void> {
    const teamId = this.mustTeamScope();
    const failures: unknown[] = [];
    const held = await this.heldMembers();
    for (const member of held) {
      await collectShutdownFailure(failures, async () => {
        await member.close({ note });
      });
    }
    const heldNames = new Set(held.map((member) => member.name));
    for (const identity of await this.rosterList()) {
      if (identity.status === 'closed' || heldNames.has(identity.name)) {
        continue;
      }
      await collectShutdownFailure(failures, async () => {
        const unbuilt = await this.openUnbuilt(identity.name);
        const closed = await unbuilt.close(note);
        if (closed.status !== unbuilt.identity.status)
          this.events.emit('state', closed);
      });
    }
    // Every member is closed now, or its close failure is already collected.
    // What a closed member still holds is a checkout its own non-forced close
    // retained, or one retained by an earlier close: the dissolve's own `force`
    // decides those, so a member that dirtied its checkout after the precheck
    // is reclaimed exactly as the dissolve authorized.
    for (const identity of await this.rosterList()) {
      if (identity.status !== 'closed' || !holdsCheckout(identity)) continue;
      await collectShutdownFailure(failures, async () => {
        await (
          await this.openUnbuilt(identity.name)
        ).reclaimWorktree(options.force);
      });
    }
    throwShutdownFailures(
      failures,
      `Team ${JSON.stringify(teamId)} members did not close for dissolve`,
    );
  }

  /**
   * Ask every member checkout a dissolve would reclaim whether it may go:
   * live, cold, and closed members alike, since a closed member can still hold
   * a checkout its own close retained. Reads records only.
   */
  async assessWorktrees(): Promise<BlockedMemberWorktree[]> {
    const blocked: BlockedMemberWorktree[] = [];
    for (const identity of await this.rosterList()) {
      if (!holdsCheckout(identity)) continue;
      const assessment = await this.worktrees.assessCleanup(identity);
      if (assessment.status === 'blocked') {
        blocked.push({ name: identity.name, reason: assessment.reason });
      }
    }
    return blocked;
  }

  private async openUnbuilt(name: string): Promise<UnbuiltAgent> {
    const unbuilt = await this.opts.agentServiceFactory.open({
      location: { dir: this.store.entityDir(name), expectedName: name },
      role: 'teammate',
    });
    if (unbuilt === null) throw teamMateNotFound(name);
    return unbuilt;
  }

  /**
   * Every member this process holds, once whatever was already building one has
   * finished. A materialization that started before the owner fenced itself is
   * still producing a live Agent, so a sweep that read only the cache would
   * miss the one runtime it most needs to stop.
   *
   * The fence refuses everything not yet admitted, but an admitted
   * `spawn`/`createLocked` call has one real disk I/O
   * (`AgentNameRegistry.allocate`, counted by {@link inFlight}) before it
   * registers a build into {@link materializations} below — a sweep that
   * snapshotted that map right after the fence rises could run in that gap
   * and see neither the pending build nor, once it lands, the entity it
   * produces. Draining {@link inFlight} first closes exactly that gap: it
   * guarantees every admitted call has *registered*, not that it has
   * finished — a call already past its allocate is still joined by the
   * `materializations`/`reopening` awaits right below, which stop at entity
   * construction and never wait on a submitted turn or a started runtime, so
   * this can never block behind the very runtime a `stop()` sweep exists to
   * kill.
   */
  private async heldMembers(): Promise<readonly AgentService[]> {
    await this.inFlight.drain();
    await Promise.allSettled([...this.materializations.values()]);
    const held = new Map<string, AgentService>();
    for (const entity of this.materializedEntities()) {
      held.set(entity.name, entity);
    }
    // A reopen owns a live Agent before the send that publishes it returns.
    // `allSettled`, not `all`: a reopen that lost the `selfCloseIfClosing`
    // race rejects, and must not abort this sweep — it never produced a live
    // entity to stop, so it is simply skipped.
    const reopened = await Promise.allSettled([...this.reopening.values()]);
    for (const outcome of reopened) {
      if (outcome.status !== 'fulfilled') continue;
      if (!outcome.value.isRetired())
        held.set(outcome.value.name, outcome.value);
    }
    return [...held.values()];
  }

  /** The Team these members belong to; dissolve is not a dispatcher verb. */
  private mustTeamScope(): string {
    if (this.teamScope === null) {
      throw new Error('bulk member dissolve is a Team capability');
    }
    return this.teamScope;
  }

  /** This collection's owner, for a scope-neutral failure message. */
  private scopeLabel(): string {
    return this.teamScope === null
      ? `dispatcher ${JSON.stringify(this.dispatcherId)}`
      : `Team ${JSON.stringify(this.teamScope)}`;
  }

  private async createFreshEntity(
    input: SpawnTeamMateInput,
    ordinary: boolean,
    options: CreateLockedTeammateOptions = {},
    /**
     * Runs on the built entity before it is published, and returns what
     * undoes it. The undo runs if publication then fails, before the failed
     * materialization settles.
     */
    beforePublish?: (entity: AgentService) => () => void,
  ): Promise<AgentService> {
    requireLifecycleText(input.name, 'TeamMate spawn name');
    requireLifecycleText(input.intent, 'TeamMate spawn intent');
    const identityPrompt = optionalLifecycleText(
      input.identity,
      'TeamMate identity',
    );
    const teamId = this.teamScope ?? undefined;
    const agentRuntime =
      input.agentRuntime ??
      defaultAgentRuntime(this.opts.config.current(), this.dispatcherId);
    // The name prefix follows the collection this Collection was bound to, not
    // anything read back out of a record. Counted into `inFlight` for exactly
    // this allocate: it is the one real disk I/O between admission and
    // registering a build into `materializations` below, and the two run in
    // the same synchronous continuation once it resolves, so a `drain()`
    // waiter is never woken before the registration lands.
    const leaveAllocating = this.inFlight.enter();
    let name: string;
    try {
      name = await this.opts.names.allocate({
        kind: teamId === undefined ? 'dispatcher-teammate' : 'team-teammate',
        base: input.name,
      });
    } finally {
      leaveAllocating();
    }
    const existing = this.liveEntity(name);
    if (existing !== null || this.materializations.has(name)) {
      throw new Error(
        `TeamMate ${JSON.stringify(name)} is already materializing`,
      );
    }
    return this.trackMaterialization(name, async () => {
      const workspace = await resolveSpawnWorkspace({
        config: this.opts.config.current(),
        worktrees: this.worktrees,
        dispatcherId: this.dispatcherId,
        name,
        request: input,
        team: this.opts.teamScope?.workspace ?? null,
      });
      const unbuilt = await this.opts.agentServiceFactory.create({
        location: { dir: this.store.entityDir(name), expectedName: name },
        creation: {
          name,
          teamId: teamId ?? null,
          agentRuntime,
          sourceCwd: workspace.sourceCwd,
          sourceRepo: workspace.sourceRepo,
          cwd: workspace.runtimeCwd,
          runtimeCwd: workspace.runtimeCwd,
          worktree: workspace.worktree,
          intent: input.intent,
          identityPrompt,
          skillSources: input.skillSources,
          status: 'stopped',
        },
        role: 'teammate',
      });
      this.events.emit('state', unbuilt.identity);
      const entity = unbuilt.build(
        await this.teammateOptions(unbuilt.identity, ordinary, options),
      );
      this.subscribeState(entity);
      let undo: (() => void) | undefined;
      try {
        undo = beforePublish?.(entity);
      } catch (error) {
        await this.closeAfterFailedCreation(entity);
        throw error;
      }
      try {
        this.entities.set(entity.name, entity);
        this.subscribeEntity(entity);
        this.selfCloseIfClosing(entity);
      } catch (error) {
        undo?.();
        throw error;
      }
      return entity;
    });
  }

  /**
   * Stop a just-registered entity's runtime immediately, and refuse to
   * proceed, when the owner is already closing.
   *
   * `spawn`/`send` cross the owner fence before `close()` publishes its
   * fence, but finish materializing their entity afterward, moments before
   * they would otherwise submit its first input — exactly the "get them
   * stopped as fast as possible" case a Dispatcher close is for. The owner's
   * first runtime-sweep pass reads its live entities before this
   * materialization finishes, so it never saw this one, and the sweep does
   * not run again until its second, post-drain pass (after this same admitted
   * call has settled) — without this check the entity would start a runtime
   * nothing kills until that later pass reaches it. `stopForHost()` releases
   * runtime authority without durably closing the entity, so a caller that
   * went on to submit anyway would simply revive it — throwing here is what
   * actually prevents that continuation, faster than waiting for the sweep's
   * second pass.
   */
  private selfCloseIfClosing(entity: AgentService): void {
    if (!this.opts.fence.isClosing()) return;
    entity.stopForHost().catch(() => undefined);
    throw new ServerShuttingDownError(
      `dispatcher '${this.dispatcherId}' is shutting down`,
    );
  }

  /** Hold one live entity, once. */
  private publish(entity: AgentService): AgentService {
    const name = entity.name;
    if (this.entities.get(name) === entity) return entity;
    this.entities.set(name, entity);
    this.subscribeEntity(entity);
    return entity;
  }

  /**
   * Open the entity already at `name`'s directory, or `null` when its
   * identity is missing. Used by a reopen (`buildReopened`) and by a
   * materialize that found a non-closed record (`materializeEntity`) —
   * both bind and load their own store through the factory, so there is no
   * store instance to carry forward from an earlier read.
   */
  private async openEntity(name: string): Promise<AgentService | null> {
    const unbuilt = await this.opts.agentServiceFactory.open({
      location: { dir: this.store.entityDir(name), expectedName: name },
      role: 'teammate',
    });
    if (unbuilt === null) return null;
    const entity = unbuilt.build(
      await this.teammateOptions(unbuilt.identity, true, {}),
    );
    this.subscribeState(entity);
    return entity;
  }

  private subscribeState(entity: AgentService): void {
    entity.events.on('state', (identity) =>
      this.events.emit('state', identity),
    );
  }

  /**
   * Runs the owning Dispatcher's `teammateLaunch` hook first, carrying this
   * collection's own Team scope: plugin skill roots follow `identity`'s own
   * roots, fenced against them, and plugin instructions follow the built-in
   * membership sentence, landing just before `identity_prompt` (see
   * {@link teammateSystemPromptOptions}).
   */
  private async teammateOptions(
    identity: AgentEntityIdentity,
    ordinary: boolean,
    options: CreateLockedTeammateOptions,
  ): Promise<Omit<TeammateServiceOptions, 'role'>> {
    const draft = await composeLaunchDraft(
      this.opts.teammateLaunch,
      identity.skill_sources,
      { teamId: this.teamScope },
    );
    const systemPrompt = teammateSystemPromptOptions(
      identity,
      options.systemPromptAppend,
      draft.instructions,
      ordinary ? this.opts.messagingOwner.memberOwner() : undefined,
    );
    return {
      runtimeId: childAgentRuntimeId(identity),
      // Every Agent a TeammateCollection owns is a TeamMate, Team-scoped or
      // not; the value comes from being this owner, never from the record.
      loggerFields: { teammate: identity.name },
      skillSources: [...identity.skill_sources, ...draft.skillSources],
      outputSchema: options.outputSchema,
      ...(ordinary
        ? {
            nativeResultRecipient:
              this.opts.completionOwner.completionRecipient(),
            mcp: {
              ...this.opts.mcp,
              delegates: [
                createTeamMateMcpDelegate({
                  kind: 'member',
                  name: identity.name,
                  owner: this.opts.messagingOwner,
                }),
              ],
            },
          }
        : {}),
      ...(systemPrompt ?? {}),
    };
  }

  /**
   * Evict this entity once it durably closes. `liveEntity` below is the same
   * eviction reached synchronously, for a reader that runs before this
   * promise settles; both agree on the same test, so whichever runs first
   * evicts and the other finds nothing left to do.
   */
  private subscribeEntity(entity: AgentService): void {
    void entity.closed.then(() => {
      if (this.entities.get(entity.name) === entity && entity.isRetired()) {
        this.entities.delete(entity.name);
      }
    });
  }

  private liveEntity(name: string): AgentService | null {
    const entity = this.entities.get(name) ?? null;
    if (entity === null || !entity.isRetired()) return entity;
    this.entities.delete(name);
    return null;
  }

  private resolveEntity(
    name: string,
  ): ResolvedTeamMate | Promise<ResolvedTeamMate> {
    const teammateName = validateAgentEntityName(name);
    const existing = this.liveEntity(teammateName);
    if (existing !== null) {
      this.assertInCollection(existing.current());
      return existing;
    }
    const inFlight = this.materializations.get(teammateName);
    if (inFlight !== undefined) return inFlight;
    return this.trackMaterialization(teammateName, () =>
      this.materializeEntity(teammateName),
    );
  }

  /**
   * Resolve one TeamMate from its durable record.
   *
   * A closed record is that TeamMate's history, not the TeamMate: constructing
   * one would put a terminal object in a collection of live entities, and bound
   * this dispatcher's memory by how many Agents it ever had. So it is handed
   * back as the record it is, and only `send` builds from it.
   */
  private async materializeEntity(name: string): Promise<ResolvedTeamMate> {
    // Asked before the record is read, because a reopen in flight has already
    // moved past what the record says.
    const reopening = this.reopening.get(name);
    if (reopening !== undefined) return reopening;
    const identity = await this.readIdentity(name);
    // A materialization elsewhere may have published this entity while the
    // read above was in flight.
    const existing = this.liveEntity(name);
    if (existing !== null) return existing;
    if (identity.status === 'closed') return { identity };
    const entity = await this.openEntity(name);
    if (entity === null) throw teamMateNotFound(name);
    return this.publish(entity);
  }

  // Generic so the flight's starter keeps the narrower result it produced
  // (spawn always builds an entity) while a joiner handles the union.
  private trackMaterialization<T extends ResolvedTeamMate>(
    name: string,
    materialize: () => Promise<T>,
  ): Promise<T> {
    let tracked: Promise<T>;
    tracked = Promise.resolve()
      .then(materialize)
      .finally(() => {
        if (this.materializations.get(name) === tracked) {
          this.materializations.delete(name);
        }
      });
    this.materializations.set(name, tracked);
    return tracked;
  }

  /**
   * A live entity's own committed value is authoritative over a fresh file
   * read (mirroring `resolveEntity`'s live-first pattern above): a runtime
   * that just wrote a status transition would otherwise race a reader that
   * skipped straight to the file.
   */
  private async mustIdentity(name: string): Promise<AgentEntityIdentity> {
    const live = this.liveEntity(name);
    if (live !== null) {
      const identity = live.current();
      this.assertInCollection(identity);
      return identity;
    }
    return this.readIdentity(name);
  }

  /** A read-only snapshot of one member's identity — no store kept. */
  private async readIdentity(name: string): Promise<AgentEntityIdentity> {
    const identity = await this.store.entity(name).read();
    if (identity === null) {
      throw teamMateNotFound(name);
    }
    this.assertInCollection(identity);
    return identity;
  }

  private async rosterList(): Promise<AgentEntityIdentity[]> {
    const identities = await this.store.list();
    return identities.filter((identity) =>
      this.assertInCollection(identity, false),
    );
  }

  /**
   * The bound collection root already decided which Agents are reachable here —
   * a leader lives at its Team root and is structurally unreachable through a
   * `teammate/` scan. What is left to check is only that the record agrees
   * about the owner it was found under.
   */
  private assertInCollection(
    identity: AgentEntityIdentity,
    throwOnMismatch = true,
  ): boolean {
    const valid =
      identity.dispatcher_id === this.dispatcherId &&
      identity.team_id === this.teamScope;
    if (!valid && throwOnMismatch) {
      throw teamMateNotFound(identity.name);
    }
    return valid;
  }

  private async closeAfterFailedCreation(entity: AgentService): Promise<void> {
    try {
      await entity.close({ note: 'TeamMate creation failed' });
    } catch (cleanupError) {
      this.opts.log.warn(
        {
          err: cleanupError,
          dispatcher_id: this.dispatcherId,
          team_id: this.teamScope,
          teammate: entity.name,
        },
        'failed to close TeamMate after creation failure',
      );
    }
  }
}

/** A managed `delete-on-close` checkout this record may still have to reclaim. */
function holdsCheckout(identity: AgentEntityIdentity): boolean {
  const { worktree } = identity;
  return (
    worktree.mode === 'managed' &&
    worktree.cleanup === 'delete-on-close' &&
    worktree.cleanup_state !== 'deleted'
  );
}

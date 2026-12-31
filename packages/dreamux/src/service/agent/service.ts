import type {
  AgentRuntime,
  AgentRuntimeEvent,
  AgentRuntimeInterruptOutcome,
  AgentRuntimeStartOutcome,
  AgentRuntimeStatus,
  RuntimeAdmission,
  TeammateRole,
} from '@excitedjs/dreamux-types';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import type { ProjectedAgent } from '../dispatcher-core-events/conversation-projection.js';

import { errorMessage } from '@excitedjs/dreamux-utils';
import { deduplicate } from '../../platform/deduplicate.js';
import { InFlightWork } from '../../platform/in-flight-work.js';
import { dispatcherCompletionSpillDir } from '../../platform/paths.js';
import {
  collectShutdownFailure,
  throwShutdownFailures,
} from '../../platform/shutdown-errors.js';
import {
  unsupportedPreparedCompletion,
  type CompletionDeliveryResult,
  type CompletionInitiator,
  type PreparedCompletionDelivery,
  type PreparedCompletionFact,
} from '../completion-router/index.js';
import { triggerForSource } from '../submission-sources.js';
import type { AgentEntityLedgerKey } from './admission.js';
import {
  asCompletionDeliveryResult,
  failedAdmissionReason,
  toSubmissionResult,
  type AdmissionLedger,
} from './admission.js';
import { prepareCompletionSubmission } from './completion-renderer.js';
import { AgentCompletionReporter } from './completion-reporter.js';
import {
  hasWorktreeToReclaim,
  requireLifecycleText,
  type AgentEntityCloseResult,
  type AgentEntityIdentity,
  type AgentEntityIdentityStatus,
  type AgentEntityRecordRow,
  type AgentEntityRuntimeStatus,
  type AgentEntitySendResult,
} from './identity.js';
import { LaunchRefreshGate } from './launch-refresh.js';
import { toRecordRow, toStatus } from './records.js';
import {
  RuntimeGeneration,
  RuntimeTerminationUnproven,
} from './runtime-generation.js';
import { AgentRuntimeStateStore } from './runtime-state.js';
import {
  agentRoleNoun,
  teammateClosedFact,
  type EntityPhase,
  type LaunchRefreshHook,
  type LockedTeammate,
  type SubmitInputOptions,
  type TeammateClosedFact,
  type TeammateServiceDeps,
  type TeammateServiceOptions,
  type WorkflowTeammateSubmitInput,
} from './service-types.js';
import { renderSubmission, type TeammateSubmitInput } from './submission.js';
import { asError, TurnTracker, type TurnAdmission } from './turn.js';
import type { RunningLaunch } from './types.js';

/** One canonical Agent entity and the sole owner of its live lifecycle. */
export class AgentService {
  readonly events = new EventEmitter<{
    state: [AgentEntityIdentity];
    'session.title.changed': [string];
  }>();
  private state: AgentRuntimeStateStore;
  private readonly runtimeGeneration: RuntimeGeneration;
  private readonly turns = new TurnTracker();
  /**
   * Core's own bounded, process-local source dedupe. It reserves a key before
   * runtime admission, so a repeat never reaches the Provider seam — which
   * carries text alone and has no source identity to deduplicate with.
   *
   * Held by the Dispatcher rather than constructed here: this service object is
   * deleted and rematerialized (reopen, retire), and a service-owned ledger
   * would reset dedupe with it.
   */
  private readonly admissions: AdmissionLedger;
  /** The entity half of every ledger key this service reserves. */
  private readonly ledgerKey: AgentEntityLedgerKey;
  private phase: EntityPhase = 'active';
  private readonly ordinaryMutations = new InFlightWork();
  private readonly reporter: AgentCompletionReporter;
  private readonly nativeResultRecipient: CompletionInitiator | undefined;
  private lockToken: object | null = null;
  private readonly refreshGate: LaunchRefreshGate;
  /**
   * Inputs already announced via `projectInput` that have not yet been handed
   * off to `TurnTracker.submit` or settled directly. While non-empty, any
   * `turn.ended` carries `continues: true` and idle `appended` defers closing.
   */
  private readonly announcedQueuedWork = new Set<object>();
  /**
   * The host stop converging what this entity already accepted.
   *
   * Separate from {@link EntityPhase} on purpose: a host stop says nothing
   * about this entity's lifecycle, so it must not move a state that means the
   * entity is on its way to closed.
   *
   * It fences the same way a lock does and for exactly its own span, so the
   * operation is the fence: a second sweep joins it instead of starting a
   * second release.
   */
  private hostStop: Promise<void> | null = null;
  /** True while `transitionToClosed` owns this entity's terminal teardown. */
  private closeInFlight = false;
  /**
   * Resolves once, the moment this entity is durably closed — the same moment
   * a `publish()` used to fire. A caller that needs to evict a closed entity
   * attaches with `.then()`; there is no unsubscribe, because a promise
   * settles once and every derived `.then()` is independent.
   */
  readonly closed: Promise<TeammateClosedFact>;
  private resolveClosed!: (fact: TeammateClosedFact) => void;
  /** The runtime role this entity's owner derived; the display fact carries it. */
  private readonly role: TeammateRole;

  constructor(
    private readonly deps: TeammateServiceDeps,
    dispatcherId: string,
    identity: AgentEntityIdentity,
    { nativeResultRecipient, ...runtimeOptions }: TeammateServiceOptions,
  ) {
    this.admissions = deps.admissions;
    this.ledgerKey = {
      dispatcherId,
      teamId: identity.team_id,
      name: identity.name,
    };
    this.state = new AgentRuntimeStateStore(deps.identities, identity);
    deps.identities.committed.on('committed', (identity) =>
      this.events.emit('state', identity),
    );
    this.role = runtimeOptions.role;
    this.nativeResultRecipient = nativeResultRecipient;
    this.reporter = new AgentCompletionReporter(
      deps.completionDelivery,
      identity.name,
      this.role,
    );
    this.closed = new Promise<TeammateClosedFact>((resolve) => {
      this.resolveClosed = resolve;
    });
    this.runtimeGeneration = new RuntimeGeneration(
      deps,
      dispatcherId,
      this.state,
      runtimeOptions,
      this,
    );
    this.refreshGate = new LaunchRefreshGate(
      this.turns,
      this.runtimeGeneration,
    );
  }

  get name(): string {
    return this.current().name;
  }

  current(): AgentEntityIdentity {
    return this.state.current();
  }

  /** True while this entity has not entered closing or closed lifecycle phases. */
  isActive(): boolean {
    return this.phase === 'active';
  }

  /** Authoritative Core activity fact: active admitted turn, start, or launch refresh in flight. */
  isBusy(): boolean {
    return (
      this.turns.hasUnsettled() ||
      this.runtimeGeneration.isStarting() ||
      this.refreshGate.isBusy()
    );
  }

  /**
   * This entity is over and its owner may drop it.
   *
   * A closed entity a Workflow still holds is deliberately not retired: its
   * lock is what keeps the collection from materializing a second live instance
   * for the same name while the holder still has the first one.
   */
  isRetired(): boolean {
    return this.phase === 'closed' && this.lockToken === null;
  }

  lock(): LockedTeammate {
    if (this.phase !== 'active') {
      throw new Error(`${agentRoleNoun(this.role, this.name)} is not active`);
    }
    if (this.lockToken !== null) {
      throw new Error(
        `${agentRoleNoun(this.role, this.name)} is already locked`,
      );
    }
    if (!this.ordinaryMutations.idle) {
      throw new Error(
        `${agentRoleNoun(this.role, this.name)} is being mutated`,
      );
    }
    if (this.turns.hasUnsettled()) {
      throw new Error(
        `${agentRoleNoun(this.role, this.name)} has an active Turn`,
      );
    }
    const token = Object.freeze({});
    this.lockToken = token;
    const handle: LockedTeammate = {
      name: this.name,
      submit: (input) => {
        this.assertLockToken(token);
        return this.submitLocked(input, token);
      },
      close: (input) => {
        this.assertLockToken(token);
        requireLifecycleText(
          input.note,
          `${agentRoleNoun(this.role, this.name)} close note`,
        );
        return this.closeAuthorized(input.note, token);
      },
      unlock: () => this.unlock(token),
    };
    return Object.freeze(handle);
  }

  /**
   * Submit one member-scoped turn and report the entity's status with the
   * outcome.
   *
   * This is not a second input path: it is `submitInput` plus the member's own
   * `nativeResultRecipient` (absent when a plugin suppresses the default member
   * channel) and the roster view its caller needs.
   */
  async send(
    input: Omit<TeammateSubmitInput, 'completionRecipient'>,
  ): Promise<AgentEntitySendResult> {
    const turn = await this.submitInput({
      ...input,
      ...(this.nativeResultRecipient !== undefined
        ? { completionRecipient: this.nativeResultRecipient }
        : {}),
    });
    return {
      teammate: this.status(),
      ...toSubmissionResult(turn),
    };
  }

  /**
   * The one admitted-input operation.
   *
   * Every ordinary submission — a Channel message, a cron fire, an Agent task,
   * a completion pushback, a Dispatcher notice — states the same seven facts and
   * gets the same treatment: reserve the duplicate key, materialize or reopen
   * the target, record the recovery subject of the turn actually admitted, and
   * hand the Runtime the assembled envelope. There is no per-source wrapper and
   * no caller-selected mode, because there is no per-source behavior left to
   * select.
   */
  async submitInput(
    input: TeammateSubmitInput,
    options?: SubmitInputOptions,
  ): Promise<TurnAdmission> {
    const leave = this.enterOrdinaryMutation('submission');
    try {
      return await this.submitAdmitted(input, { wake: true, ...options });
    } finally {
      leave();
    }
  }

  /**
   * The admitted submission itself, without the ordinary-mutation fence.
   *
   * Split out for the two callers that are authorized some other way: the
   * locked Workflow path, which the ordinary fence would refuse precisely
   * because it holds the lock, and a completion push-back, which takes the
   * fence itself and then asks for `wake: false`. Every ledger rule, every
   * rendering rule, and the one display announcement still live here once.
   *
   * `wake` is the whole difference between an ordinary input and a push-back.
   * An ordinary input materializes or reopens its target; a push-back is only
   * meaningful to a runtime that is already live, so a stopped recipient is
   * reported back instead of being silently woken by an answer nobody asked
   * it to read. It is deliberately not on the public surface: no caller
   * chooses it, the kind of submission does.
   */
  private submitAdmitted(
    input: TeammateSubmitInput,
    options: {
      wake: boolean;
      launchRefresh?: LaunchRefreshHook;
    },
  ): Promise<TurnAdmission> {
    // Rendering is validated before the key is reserved: an unsafe source or
    // attribute name is a defect in the calling path, and it must not consume a
    // duplicate reservation on its way to failing.
    const text = renderSubmission(input);
    return this.admissions.admit(this.ledgerKey, input.sourceId, async () => {
      // Run pre-admission hooks inside the ledger so deduplicated repeats never
      // fire side effects or request a launch refresh, and before `projectInput`
      // so a pre-admission refusal (e.g. closing Team) opens no orphan card.
      const needsRefresh =
        (await options.launchRefresh?.shouldRefresh()) ?? false;
      // Announced before anything below can fail, so a submission that never
      // reaches a runtime is still visible together with the text that failed
      // — which is the whole point of showing it. A deduplicated repeat never
      // gets here, because the original already announced itself.
      this.projectInput(input);
      const workToken = {};
      this.announcedQueuedWork.add(workToken);
      const leaveQueued = (): void => {
        this.announcedQueuedWork.delete(workToken);
      };
      try {
        const { admission, interruptedByUser } = await this.admitToRuntime(
          input,
          text,
          options.wake,
          leaveQueued,
          needsRefresh ? options.launchRefresh : undefined,
        );
        leaveQueued();
        if (interruptedByUser) return admission;
        // Only a `submitted` admission produces a turn, and only a turn's
        // runtime ever reports a native end. Every other outcome would leave
        // the stream waiting forever unless an `appended` input joined an
        // active turn or another announced input is already queued behind it.
        const failure = failedAdmissionReason(admission);
        if (failure !== null) {
          this.projectFailedEnd(failure);
        } else if (
          admission.status === 'appended' &&
          !this.turns.hasUnsettled() &&
          !this.hasAnnouncedQueuedWork()
        ) {
          this.projectTurnEnd('completed', null);
        }
        return admission;
      } catch (error) {
        leaveQueued();
        this.projectFailedEnd(errorMessage(error));
        throw error;
      } finally {
        leaveQueued();
      }
    });
  }

  private async admitToRuntime(
    input: TeammateSubmitInput,
    text: string,
    wake: boolean,
    onHandedOff: () => void,
    launchRefresh?: LaunchRefreshHook,
  ): Promise<{ admission: TurnAdmission; interruptedByUser: boolean }> {
    let acquired;
    try {
      acquired = await this.refreshGate.acquireForSubmission({
        launchRefresh,
        isActive: () => this.owesCompletion(),
        beginStart: () => this.ensureRuntimeStarted(true),
        onCancelByInterrupt: onHandedOff,
      });
    } catch (error) {
      if (
        error instanceof RuntimeTerminationUnproven &&
        this.hostStop === null
      ) {
        this.phase = 'closing';
      }
      throw error;
    }
    if (acquired.leavePreSubmit === null) {
      return {
        admission: { status: 'stopped' },
        interruptedByUser: acquired.interruptedByUser,
      };
    }
    let submission: Promise<TurnAdmission>;
    try {
      let runtime =
        acquired.startPromise !== null
          ? await acquired.startPromise
          : await this.ensureRuntimeStarted(wake);
      if (runtime === null) {
        return { admission: { status: 'stopped' }, interruptedByUser: false };
      }
      // Inside the admission closure, so a deduplicated repeat neither
      // rewrites the recovery subject nor submits a second turn. Every
      // `TeammateSubmitInput` producer reads `intent` through a non-blank-string
      // reader, so a defined value here is never empty.
      if (input.intent !== undefined) {
        await this.state.update({ intent: input.intent });
        runtime = await this.ensureRuntimeStarted(wake);
        if (runtime === null) {
          return { admission: { status: 'stopped' }, interruptedByUser: false };
        }
      }
      // Atomically transfer ownership from `announcedQueuedWork` to
      // `TurnTracker.inFlightAdmissions` in the same synchronous turn (zero
      // await between them), so even a synchronous `turn.ended` emitted inside
      // `runtime.submit()` never sees its own queued token or self-continues.
      onHandedOff();
      submission = this.submitRuntimeTurn(
        // The source says why this turn exists; the trigger says it in the
        // runtime's vocabulary.
        () => runtime.submit({ text, trigger: triggerForSource(input.source) }),
        input.completionRecipient ?? null,
      );
    } finally {
      acquired.leavePreSubmit();
    }
    return { admission: await submission, interruptedByUser: false };
  }

  private hasAnnouncedQueuedWork(): boolean {
    return this.announcedQueuedWork.size > 0;
  }

  private submitRuntimeTurn(
    operation: () => Promise<RuntimeAdmission>,
    completionRecipient: CompletionInitiator | null,
  ): Promise<TurnAdmission> {
    if (this.phase !== 'active') return Promise.resolve({ status: 'stopped' });
    return this.turns.submit(operation, (completion, outcome) => {
      if (this.owesCompletion()) {
        this.reporter.report(completionRecipient, completion, outcome);
      }
    });
  }

  /** Native publication and requested settlement each read their own eligibility. */
  private owesCompletion(): boolean {
    return this.phase === 'active' && this.hostStop === null;
  }

  observeRuntimeEvent(event: AgentRuntimeEvent): void {
    try {
      if (event.kind === 'turn.result') {
        if (this.owesCompletion()) {
          this.reporter.report(
            this.nativeResultRecipient ?? null,
            event.completion,
            event.completion,
          );
        }
        return;
      }
      if (event.kind === 'session.title.changed') {
        this.events.emit('session.title.changed', event.title);
        return;
      }
      // Any `turn.ended` while additional announced inputs are already queued
      // carries `continues: true` so subscribers keep their turn surface alive
      // while still observing the ending turn's status and failure reason.
      this.deps.conversationProjection.projectActivity(
        this.projectedAgent(),
        event,
        event.kind === 'turn.ended' && this.hasAnnouncedQueuedWork()
          ? { continues: true }
          : undefined,
      );
    } catch (error) {
      this.deps.log.error(
        { teammate: this.name, kind: event.kind, error: errorMessage(error) },
        'Agent Runtime event observer failed',
      );
    }
  }

  /**
   * Interrupt the current turn without waking this Agent.
   *
   * Only a runtime this process already owns is interrupted; a runtime is
   * never started to interrupt it. A start that failed leaves nothing to
   * interrupt, so it reads as no runtime the way every other caller of
   * `existingRuntimeAfterStart` reads it — raising it here would answer an
   * interrupt with the spawn's error instead of saying that nothing is
   * running.
   */
  async interrupt(): Promise<AgentRuntimeInterruptOutcome> {
    return this.refreshGate.interrupt(() => this.projectInterruptedEnd());
  }

  /**
   * Say that this entity accepted an input, on the entity's own display stream.
   *
   * The fact carries the source's own body. The envelope is delivery formatting
   * for the model, and repeating it here would show provenance markup back to a
   * human reader.
   */
  private projectInput(input: TeammateSubmitInput): void {
    this.deps.conversationProjection.projectInput(this.projectedAgent(), {
      source: input.source,
      sourceId: input.sourceId ?? null,
      text: input.text,
      notice: input.notice ?? null,
      occurredAt: Date.now(),
    });
  }

  private projectFailedEnd(reason: string): void {
    // Every card is this entity's, one at a time, and this end closes the one
    // that is open unless more announced work is already queued behind it.
    // `unsettled_turn` says which shape follows: a non-`submitted` admission
    // never retains a turn of its own, so `true` means work was already running
    // and will open a further card for the rest of itself.
    this.deps.log.warn(
      {
        teammate: this.name,
        unsettled_turn: this.turns.hasUnsettled(),
        reason,
      },
      'ending the agent display as failed for an input no runtime accepted',
    );
    this.projectTurnEnd('failed', reason);
  }

  private projectInterruptedEnd(): void {
    const occurredAt = Date.now();
    this.deps.conversationProjection.projectActivity(this.projectedAgent(), {
      kind: 'turn.interrupted',
      id: randomUUID(),
      occurredAt,
    });
    this.projectTurnEnd('interrupted', null, occurredAt);
  }

  private projectTurnEnd(
    status: 'completed' | 'failed' | 'interrupted',
    reason: string | null,
    occurredAt = Date.now(),
  ): void {
    this.deps.conversationProjection.projectActivity(
      this.projectedAgent(),
      { kind: 'turn.ended', occurredAt, status, reason },
      this.hasAnnouncedQueuedWork() ? { continues: true } : undefined,
    );
  }

  private projectedAgent(): ProjectedAgent {
    return { identity: this.current(), role: this.role };
  }

  async prepareCompletion(
    completion: PreparedCompletionFact,
  ): Promise<PreparedCompletionDelivery> {
    let leave: (() => void) | null = null;
    try {
      leave = this.enterOrdinaryMutation('completion preparation');
    } catch {
      return unsupportedPreparedCompletion('teammate is not writable');
    }
    try {
      // Wait for an active launch swap so a completion arriving mid-recycle
      // joins the replacement runtime's start instead of dropping as stopped.
      await this.refreshGate.waitForSwap();
      const runtime = await this.runtimeGeneration
        .existingRuntimeAfterStart()
        .catch(() => null);
      if (runtime === null) {
        return unsupportedPreparedCompletion('teammate runtime not running');
      }
      // The body says whose work finished in prose the model reads; the notice
      // says the same in facts, so a display can show one line without parsing
      // that prose back apart.
      const input = await prepareCompletionSubmission(
        completion,
        dispatcherCompletionSpillDir(this.current().dispatcher_id),
      );
      return Object.freeze({
        submit: () => this.submitCompletionInput(input),
      });
    } finally {
      leave();
    }
  }

  /**
   * Release the host's runtime authority over this entity, without closing it.
   *
   * A process stop and a failed dispatcher start both have to give back what
   * the run took — the native runtime, its MCP authority, its write generation
   * — and nothing else. The entity keeps its durable identity, its status, and
   * its worktree: nobody asked it to close, and a host that closed it on the
   * way out would be deciding a product lifecycle no operator requested.
   *
   * Accepted work converges first, in the order a close uses. A turn this
   * stop ends is not reported: the host that asked for the stop is the party
   * that would read the report, and a stopped-by-shutdown card is not news to
   * anyone. The fence is published before the native stop, so a turn admitted
   * ahead of it reads the fence when it settles, and one admitted behind it
   * finds the runtime already stopped.
   *
   * Admission is fenced only while that convergence runs. The dispatcher owns
   * the real fences, and the same process may start again without
   * rematerializing this entity, so an entity left permanently refusing input
   * would be fencing the wrong thing. Work admitted before those fences that
   * revives a runtime is what the caller's second, idempotent sweep is for.
   *
   * An entity that is closing, held closed, or retired is already giving up
   * the same authority through its own terminal path; joining it here would
   * only race it.
   */
  stopForHost(): Promise<void> {
    if (this.phase === 'closed' || this.closeInFlight) return Promise.resolve();
    if (
      this.phase === 'closing' &&
      this.runtimeGeneration.hasNoRuntimeAuthority()
    ) {
      return Promise.resolve();
    }
    if (this.hostStop !== null) return this.hostStop;
    const task = Promise.resolve()
      .then(() => this.convergeRuntimeWork())
      .finally(() => {
        this.hostStop = null;
        if (this.phase === 'active') this.refreshGate.resetAfterHostStop();
      });
    this.hostStop = task;
    return task;
  }

  private async convergeRuntimeWork(): Promise<void> {
    // A lock is not consulted: an entity a Workflow still holds would
    // otherwise keep a live native runtime past process exit, and the
    // Workflow owner has already been stopped by the same sweep.
    //
    // Cancel any refresh waiting on idle turns immediately so a failed runtime
    // stop cannot strand `ordinaryMutations.drain()` ahead of `convergeRetained()`.
    // A native stop that fails does not skip the convergence behind it: an
    // admission that was in flight when the fence went up must still attach
    // while `hostStop` is set, or its turn would settle later with the fence
    // gone and report a stop nobody is left to read.
    this.refreshGate.abortForStop();
    const failures: unknown[] = [];
    await collectShutdownFailure(failures, () =>
      this.runtimeGeneration.stopRuntime(),
    );
    await this.turns.drainAdmissions();
    await this.ordinaryMutations.drain();
    await collectShutdownFailure(failures, () =>
      this.turns.convergeRetained(this.current().name),
    );
    await collectShutdownFailure(failures, () => this.reporter.converge());
    throwShutdownFailures(
      failures,
      `${agentRoleNoun(this.role, this.name)} did not converge during runtime release: ` +
        failures.map((error) => asError(error).message).join('; '),
    );
  }

  close(input: { note: string }): Promise<AgentEntityCloseResult> {
    requireLifecycleText(
      input.note,
      `${agentRoleNoun(this.role, this.name)} close note`,
    );
    if (this.lockToken !== null) {
      return Promise.reject(
        new Error(`${agentRoleNoun(this.role, this.name)} is locked`),
      );
    }
    return this.closeAuthorized(input.note, null);
  }

  status(): AgentEntityRuntimeStatus {
    const identity = this.current();
    return toStatus(
      identity,
      this.runtimeStatus(),
      this.effectiveIdentityStatus(identity),
    );
  }

  historyRow(): AgentEntityRecordRow {
    const identity = this.current();
    return toRecordRow(
      identity,
      this.runtimeStatus(),
      this.effectiveIdentityStatus(identity),
    );
  }

  /** Read-only lifecycle projection; durable closure is still store-owned. */
  private effectiveIdentityStatus(
    identity: AgentEntityIdentity,
  ): AgentEntityIdentityStatus {
    if (
      this.phase === 'closing' &&
      this.runtimeGeneration.hasNoRuntimeAuthority()
    ) {
      return 'stopped';
    }
    return identity.status;
  }

  runtimeStatus(): AgentRuntimeStatus | null {
    return this.state.runtimeStatus();
  }

  sessionId(): string | null {
    return this.current().session_id;
  }

  /** The running generation's provider and config, or `null` when none runs. */
  runningLaunch(): RunningLaunch | null {
    return this.runtimeGeneration.runningLaunch();
  }

  /**
   * What the live runtime's `start` restored, or `null` when no runtime has
   * started in this process. Callers must not read `null` as "fresh".
   */
  startContinuity(): AgentRuntimeStartOutcome['continuity'] | null {
    return this.runtimeGeneration.startContinuity();
  }

  /** Composition-only eager activation; lifecycle callers use admitted inputs. */
  async activate(): Promise<void> {
    const leave = this.enterOrdinaryMutation('activation');
    try {
      await this.ensureRuntimeStarted();
    } finally {
      leave();
    }
  }

  /**
   * Start this entity's runtime, keeping this class's own `phase` in sync
   * with what a start actually produced. Every caller of
   * `runtimeGeneration.ensureStarted()` goes through here instead of calling
   * it directly, because `ensureStarted()` no longer notices a close that
   * raced it: it either starts the runtime and returns, or fails to.
   *
   * A close moving `phase` away from `'active'` while a start this method
   * began is still in flight is the one race this method exists for: checked
   * once before spending a launch on an entity already leaving, and again
   * once that launch resolves, since `phase` may have moved during the
   * awaited native start. The runtime a losing start produced is stopped here
   * rather than left for a caller to notice was returned but unusable —
   * `runtimeGeneration.stopRuntime()` is idempotent, so a close racing the
   * same runtime concurrently costs nothing extra. A host stop is not this
   * race: it never moves `phase`, and its own `stopRuntime()` call already
   * joins a start in flight the same way.
   *
   * A start whose own rollback could not prove the runtime dead is the one
   * runtime failure that changes this entity's lifecycle on its own: moving
   * `phase` to `'closing'` is what keeps every later caller from reusing a
   * runtime handle nothing here could stop, since `ensureStarted()` treats a
   * non-null handle as already live and never revisits it.
   *
   * Returns whether the runtime is up and this entity is still active.
   */
  private async ensureRuntimeStarted(
    wake = true,
  ): Promise<AgentRuntime | null> {
    if (this.phase !== 'active' || this.hostStop !== null) return null;
    const recovering = this.state.isRuntimeDegraded();
    let runtime: AgentRuntime | null;
    try {
      runtime = await this.runtimeGeneration.ensureStarted({ wake });
    } catch (error) {
      if (error instanceof RuntimeTerminationUnproven) this.phase = 'closing';
      throw error;
    }
    if (this.phase !== 'active') {
      await this.runtimeGeneration.stopRuntime();
      return null;
    }
    if (runtime === null || this.hostStop !== null) return null;
    if (recovering) {
      await this.turns.drainAdmissions();
      if (
        this.phase !== 'active' ||
        this.hostStop !== null ||
        this.runtimeGeneration.hasNoRuntimeAuthority()
      ) {
        return null;
      }
    }
    return runtime;
  }

  private async submitLocked(
    input: WorkflowTeammateSubmitInput,
    token: object,
  ): Promise<TurnAdmission> {
    this.assertLockToken(token);
    if ((await this.ensureRuntimeStarted()) === null) {
      return { status: 'stopped' };
    }
    this.assertLockToken(token);
    const extra =
      input.reminder === undefined ? {} : { reminder: input.reminder };
    const submission = { source: input.source, text: input.prompt, ...extra };
    return this.submitAdmitted(submission, { wake: true });
  }

  /**
   * Deliver a prepared completion into a running runtime.
   *
   * It is an ordinary admitted input asking not to wake its target, so it gets
   * the same ledger, the same rendering, and the same display announcement as
   * anything else this entity accepts. Only the answer shape differs, and that
   * is one stated mapping of the admission the entity already made.
   */
  private async submitCompletionInput(
    input: TeammateSubmitInput,
  ): Promise<CompletionDeliveryResult> {
    let leave: (() => void) | null = null;
    try {
      leave = this.enterOrdinaryMutation('completion input');
    } catch {
      return { status: 'unsupported', reason: 'teammate is not writable' };
    }
    try {
      return asCompletionDeliveryResult(
        await this.submitAdmitted(input, { wake: false }),
      );
    } finally {
      leave();
    }
  }

  private closeAuthorized(
    closeNote: string,
    token: object | null,
  ): Promise<AgentEntityCloseResult> {
    if (token !== null) this.assertLockToken(token);
    if (this.phase === 'closed') {
      return Promise.resolve({ teammate: this.status() });
    }
    const identity = this.current();
    if (
      this.phase === 'active' &&
      identity.status === 'closed' &&
      this.runtimeGeneration.hasNoRuntimeAuthority()
    ) {
      const closedAt = identity.closed_at;
      if (closedAt === null) {
        return Promise.reject(
          new Error(
            `durable closed ${agentRoleNoun(this.role, this.name)} has no closed_at`,
          ),
        );
      }
      this.phase = 'closed';
      if (token === null)
        this.resolveClosed(teammateClosedFact(this.current(), closedAt));
      return Promise.resolve({ teammate: this.status() });
    }
    if (this.phase === 'active') this.phase = 'closing';
    return this.transitionToClosed(closeNote, token);
  }

  @deduplicate
  private async transitionToClosed(
    closeNote: string,
    token: object | null,
  ): Promise<AgentEntityCloseResult> {
    this.closeInFlight = true;
    try {
      await this.convergeRuntimeWork();

      const identity = this.current();
      const worktree = hasWorktreeToReclaim(identity)
        ? await this.deps.worktrees.cleanup(identity)
        : identity.worktree;
      const closedAt = Date.now();
      const closed = await this.state.update({
        status: 'closed',
        closedAt,
        closeNote,
        worktree,
      });
      this.phase = 'closed';
      // A held entity publishes its terminal fact at unlock instead: an owner
      // that evicted it now would materialize a second live instance for the
      // same name while the holder still has this one.
      if (token === null) {
        this.resolveClosed(teammateClosedFact(this.current(), closedAt));
      } else {
        this.assertLockToken(token);
      }
      return { teammate: toStatus(closed, null) };
    } finally {
      this.closeInFlight = false;
    }
  }

  private unlock(token: object): void {
    this.assertLockToken(token);
    if (this.phase === 'closing') {
      throw new Error(
        `${agentRoleNoun(this.role, this.name)} cannot unlock while closing`,
      );
    }
    this.lockToken = null;
    if (this.phase === 'closed') {
      const closedAt = this.current().closed_at;
      if (closedAt === null) {
        throw new Error(
          `closed-held ${agentRoleNoun(this.role, this.name)} has no durable closed_at`,
        );
      }
      this.resolveClosed(teammateClosedFact(this.current(), closedAt));
    }
  }

  private enterOrdinaryMutation(label: string): () => void {
    if (
      this.phase !== 'active' ||
      this.lockToken !== null ||
      this.hostStop !== null
    ) {
      throw new Error(
        `${agentRoleNoun(this.role, this.name)} cannot accept ${label}`,
      );
    }
    return this.ordinaryMutations.enter();
  }

  private assertLockToken(token: object): void {
    if (this.lockToken !== token) {
      throw new Error(`stale lock for ${agentRoleNoun(this.role, this.name)}`);
    }
  }
}

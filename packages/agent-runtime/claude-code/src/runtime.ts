/** Resident Claude Code AgentRuntime using stream-json stdio. */
import { createDefaultClaudeCodeSession } from './supervisor.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import type {
  AgentRuntime,
  AgentRuntimeIdentity,
  AgentRuntimeInterruptOutcome,
  AgentRuntimeStartOutcome,
  AgentRuntimeStatus,
  AgentRuntimeSubmissionInput,
  DreamuxLogger,
  RuntimeAdmission,
  TurnTrigger,
} from '@excitedjs/dreamux-types';
import {
  materializeSkillAddDir,
  RuntimeStateFence,
} from '@excitedjs/dreamux-utils';
import { claudeCodeResidentArgs } from './args.js';
import type { DispatcherClaudeCodeConfig } from './config.js';
import { stringifyClaudeCodeMcpConfig } from './mcp-config.js';
import { claudeSpawnEnv } from './paths.js';
import type { SubmissionEnvelope } from './stream.js';
import {
  createNativeActivityState,
  endNativeTurn,
  handleProtocolEvent,
  type NativeActivityState,
} from './runtime-activity.js';
import type { ClaudeCodeRuntimeDeps } from './runtime-deps.js';
import type { ClaudeCodeSession } from './supervisor.js';
import type { ClaudeProtocolEvent } from './types.js';

/** Per-turn stream-inactivity timeout (ms) before reaping a stalled resident child. */
const CLAUDE_CODE_TURN_TIMEOUT_MS = 600_000;

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The Claude Code agent runtime for one dispatcher. A single resident
 * stream-json child accepts every input through the same native write path.
 * Admission returns after the write is acknowledged; each request is settled
 * by the session that consumed it, independently of later inputs.
 */
export class ClaudeCodeRuntime implements AgentRuntime {
  private readonly dispatcherId: string;
  private readonly config: DispatcherClaudeCodeConfig;
  private readonly bin: string;
  private readonly cwd: string;
  private readonly mcpConfigJson: string;
  /**
   * The materialized Claude view of this runtime's skill sources, or null when
   * it has none. The adapter root is keyed by what the sources hold on disk, so
   * it is only known once `startRuntime` has read them; every spawn happens
   * after that.
   */
  private skillAddDirRoot: string | null = null;
  private readonly stderrLogPath: string;
  private readonly logger: DreamuxLogger;
  private status: AgentRuntimeStatus = 'declared';
  private threadId: string | null;
  private readonly resumed: boolean;
  /**
   * The provider-local fatal path for authoritative state writes. Any failure
   * to persist — a revoked lease or a plain write failure — fences input and
   * tears the resident child down; the runtime never continues on a state
   * record it could not update.
   */
  private readonly fence = new RuntimeStateFence({
    terminate: () => this.terminateForFence(),
    log: (level, message, error) => this.log(level, message, error),
  });
  private stopped = false;
  private ready = false;
  private readonly pendingAdmissions = new Set<Promise<RuntimeAdmission>>();
  private session: ClaudeCodeSession | null = null;
  private activity!: NativeActivityState;
  private startTask: Promise<AgentRuntimeStartOutcome> | null = null;
  private stopTask: Promise<void> | null = null;
  private generation = 0;

  constructor(
    identity: AgentRuntimeIdentity,
    private readonly deps: ClaudeCodeRuntimeDeps,
  ) {
    const priorSessionId = identity.sessionId;
    this.dispatcherId = identity.runtimeId;
    this.config = deps.config;
    this.bin = this.config.bin;
    this.cwd = deps.cwd;
    this.mcpConfigJson = stringifyClaudeCodeMcpConfig(deps.mcpServers);
    // Compose the resident stream-json child's stderr log under the neutral
    // central logs root (B2): core no longer names a per-runtime log file. The
    // host supplies a unique, filesystem-safe `runtimeId`.
    this.stderrLogPath = join(
      deps.paths.logsDir(),
      'claude-code',
      `${this.dispatcherId}.stderr.log`,
    );
    this.threadId = priorSessionId;
    this.resumed = priorSessionId !== null;
    this.logger = deps.logger;
  }

  start(): Promise<AgentRuntimeStartOutcome> {
    if (this.stopped) {
      return Promise.reject(new Error('claude-code runtime is stopped'));
    }
    if (this.startTask !== null) return this.startTask;
    if (this.status === 'ready') return Promise.resolve(this.startOutcome());
    const generation = this.generation;
    const task = this.startRuntime(generation);
    this.startTask = task;
    void task
      .finally(() => {
        if (this.startTask === task) this.startTask = null;
      })
      .catch(() => undefined);
    return task;
  }

  /**
   * Recovery is continuous by contract: when a prior session exists the child is
   * always spawned with `--resume`, and a failed resume propagates out of
   * `start` rather than silently becoming a fresh session.
   */
  private async startRuntime(
    generation: number,
  ): Promise<AgentRuntimeStartOutcome> {
    this.assertGeneration(generation);
    await this.publishStatus('starting');
    try {
      this.skillAddDirRoot = await materializeSkillAddDir({
        cacheDir: this.deps.paths.cacheDir(),
        providerDir: 'claude-code',
        skillsSubdir: ['.claude', 'skills'],
        sources: this.deps.skillSources,
      });
      this.assertGeneration(generation);
      // Spawn the resident child up front so the runtime is truly resident
      // (Codex-aligned). A missing/broken `claude` binary fails here and drives
      // the runtime to degraded + throws, rather than a silent no-op.
      await this.createSession(generation);
      this.assertGeneration(generation);
    } catch (err) {
      if (!this.stopped && generation === this.generation) {
        await this.settleStatus('degraded', err);
      }
      throw err;
    }
    // The ready state must be durable before start resolves, so this publish is
    // awaited un-swallowed unlike the best-effort background status writes.
    await this.publishStatus('ready');
    this.assertGeneration(generation);
    this.ready = true;
    return this.startOutcome();
  }

  private startOutcome(): AgentRuntimeStartOutcome {
    return Object.freeze({
      continuity: this.resumed ? 'resumed' : 'fresh',
    });
  }

  async stop(): Promise<void> {
    if (this.stopTask !== null) return this.stopTask;
    // A fenced runtime is already being torn down by the fence. Join that
    // teardown instead of publishing a terminal state through the sink that
    // just failed, and never report a stop the fence could not prove.
    if (this.fence.isFenced) return this.track(this.stopAfterFatalTeardown());
    if (this.status === 'stopped') return;
    const wasReady = this.ready;
    this.stopped = true;
    this.ready = false;
    this.generation += 1;
    // A live child being torn down will never report the native turn it was
    // still running, so this stop reports one interrupted end for it, without
    // asking whether a turn was open: the runtime keeps no such answer, and a
    // consumer with nothing open ignores the end. Only a runtime that finished
    // starting emits this end: a start that failed (including during durable
    // session/ready publication) leaves the card open for Core's own failed
    // end carrying the real start error.
    if (wasReady && this.session?.isAlive())
      this.endNativeTurn('interrupted', null);
    return this.track(this.stopRuntime());
  }

  /** Single-flight the stop task, releasing the slot so a failure can retry. */
  private track(task: Promise<void>): Promise<void> {
    this.stopTask = task;
    void task.catch(() => {
      if (this.stopTask === task) this.stopTask = null;
    });
    return task;
  }

  /**
   * Converge a stop that arrived after the fence already started the fatal
   * teardown. A teardown that succeeded left the runtime stopped; one that
   * failed retained the resident session, so this retries against that retained
   * authority and rejects if the retry fails too.
   */
  private async stopAfterFatalTeardown(): Promise<void> {
    let fatal: unknown = null;
    try {
      await this.fence.terminated();
    } catch (error) {
      fatal = error;
    }
    if (fatal !== null) {
      this.log(
        'warn',
        'retrying claude-code teardown after a fatal state write left it unproven',
        fatal,
      );
      const session = this.session;
      if (session !== null) {
        // Rejects out of `stop()`: the child was not proved dead, and the
        // session reference stays so a further retry still has authority.
        await session.stop();
        if (this.session === session) this.session = null;
      }
    }
    // Same quiescence as an ordinary stop, on both paths.
    await this.drainAdmissions();
    this.status = 'stopped';
  }

  private async stopRuntime(): Promise<void> {
    const sessionAtStop = this.session;
    const sessionStop = sessionAtStop?.stop() ?? null;
    void sessionStop?.catch(() => undefined);
    await this.settleStatus('stopping');
    const session = this.session;
    if (session !== null) {
      await (session === sessionAtStop && sessionStop !== null
        ? sessionStop
        : session.stop());
      if (this.session === session) this.session = null;
    }
    await this.startTask?.catch(() => undefined);
    await this.drainAdmissions();
    await this.settleStatus('stopped');
  }

  /**
   * Admit one already-rendered submission. The runtime holds no source ledger:
   * the text is the complete model-facing message, and deduplication is Core's,
   * ahead of this call.
   */
  submit(input: AgentRuntimeSubmissionInput): Promise<RuntimeAdmission> {
    return this.trackAdmission(this.acceptInput(input.text, input.trigger));
  }

  /**
   * Interrupt the resident session's outstanding work.
   *
   * The session is only asked when one is already up: an interrupt must not
   * wait for, or inherit the failure of, a spawn it did not initiate. A session
   * with nothing outstanding answers false and this answers `idle`, so the
   * caller can say no turn is running rather than claim it stopped one.
   */
  async interrupt(): Promise<AgentRuntimeInterruptOutcome> {
    const session = this.session;
    if (this.stopped || session === null || !session.isAlive())
      return { status: 'idle' };
    return (await session.interrupt('Interrupted by Dreamux user command.'))
      ? { status: 'interrupted' }
      : { status: 'idle' };
  }

  private async acceptInput(
    text: string,
    trigger?: TurnTrigger,
  ): Promise<RuntimeAdmission> {
    // Yield one microtask before writing so synchronous teardown or exit
    // events in the same turn take effect before this submission hits stdin.
    await Promise.resolve();
    if (this.stopped || this.fence.isFenced) return { status: 'stopped' };
    const session = this.session;
    if (this.status !== 'ready' || session === null || !session.isAlive()) {
      return {
        status: 'failed',
        error: new Error('claude-code runtime is not ready'),
      };
    }
    // Delivery is unchanged: this runtime hands every submission to a resident
    // session that reads it mid-turn and never aborts a running response, so no
    // trigger needs to change when the text arrives. What the trigger does
    // change is what the message says it is, which the CLI records and reasons
    // about — see `submissionOrigin`.
    return session.submit(text, undefined, submissionOrigin(trigger));
  }

  private trackAdmission(
    admission: Promise<RuntimeAdmission>,
  ): Promise<RuntimeAdmission> {
    this.pendingAdmissions.add(admission);
    void admission
      .finally(() => {
        this.pendingAdmissions.delete(admission);
      })
      .catch(() => undefined);
    return admission;
  }

  private async drainAdmissions(): Promise<void> {
    while (this.pendingAdmissions.size > 0) {
      await Promise.allSettled([...this.pendingAdmissions]);
    }
  }

  private endNativeTurn(
    status: 'completed' | 'failed' | 'interrupted',
    reason: string | null,
  ): void {
    endNativeTurn(status, reason, {
      activity: this.activity,
      events: this.deps.events,
    });
  }

  private async createSession(generation: number): Promise<ClaudeCodeSession> {
    this.assertGeneration(generation);
    const previous = this.session;
    if (previous !== null) {
      await previous.stop();
      if (this.session === previous) this.session = null;
      this.assertGeneration(generation);
    }
    const priorThreadId = this.threadId;
    const resuming = priorThreadId !== null;
    const candidateSessionId = priorThreadId ?? randomUUID();
    const args = claudeCodeResidentArgs({
      config: this.config,
      mcpConfigJson: this.mcpConfigJson,
      ...(resuming
        ? { resumeSessionId: candidateSessionId }
        : { freshSessionId: candidateSessionId }),
      systemPromptAppend: this.deps.systemPromptAppend,
      skillAddDirs: this.skillAddDirRoot === null ? [] : [this.skillAddDirRoot],
      disableFeatures: this.deps.disableFeatures,
      outputSchema: this.deps.outputSchema,
    });
    const activity = createNativeActivityState(this.deps.events);
    this.activity = activity;
    const session = createDefaultClaudeCodeSession({
      bin: this.bin,
      args,
      cwd: this.cwd,
      env: claudeSpawnEnv(this.config.extra_env),
      stderrLogPath: this.stderrLogPath,
      sessionId: candidateSessionId,
      outputSchemaEnabled: this.deps.outputSchema !== undefined,
      turnTimeoutMs: CLAUDE_CODE_TURN_TIMEOUT_MS,
      remoteControl: this.config.remote_control,
      onRemoteControlUrl: this.config.remote_control
        ? (url) => {
            this.log('info', `claude-code remote control URL: ${url}`);
          }
        : undefined,
      events: this.deps.events,
      onProtocolEvent: (event) => this.onProtocolEvent(event, activity),
      logger: this.logger,
    });
    session.setOnExit((error) => {
      void this.onSessionExit(session, error);
    });
    // Retain termination authority before spawn.
    this.session = session;
    try {
      this.assertGeneration(generation);
      await session.start();
      this.assertGeneration(generation);
      // Publish resolves only after the durable write, so awaiting it here is
      // what makes the session durable before start resolves.
      await this.fence.publish(() =>
        this.deps.state.publish({
          kind: 'session',
          sessionId: candidateSessionId,
        }),
      );
      this.assertGeneration(generation);
      if (this.session !== session || !session.isAlive()) {
        throw new Error('claude resident child exited');
      }
      this.threadId = candidateSessionId;
    } catch (error) {
      if (this.stopped) throw error;
      try {
        await session.stop();
        if (this.session === session) this.session = null;
      } catch (stopError) {
        throw new AggregateError(
          [error, stopError],
          'claude session start failed and termination could not be proved',
        );
      }
      throw error;
    }
    return session;
  }

  /** React to an unexpected resident-child exit: degrade and drop the session. */
  private async onSessionExit(
    session: ClaudeCodeSession,
    error: Error,
  ): Promise<void> {
    if (this.session !== session) return; // already replaced/stopped
    if (this.stopped) return;
    const wasReady = this.ready;
    this.ready = false;
    // Invalidate any in-flight start generation synchronously so an active
    // `start()` awaiting durable `session` or `ready` publication rejects
    // instead of returning success on a dead child.
    this.generation += 1;
    this.log('error', 'claude-code resident child exited unexpectedly');
    if (wasReady) this.endNativeTurn('failed', error.message);
    // Publish `degraded` synchronously before awaiting teardown so Core sees
    // the degraded generation immediately (including for `wake: false`
    // completion delivery) and joins the single-flight `session.stop()` during
    // retirement.
    this.setStatus('degraded', error);
    try {
      await session.stop();
      if (this.session === session) this.session = null;
    } catch (stopError) {
      this.log('error', 'claude-code teardown after exit failed', stopError);
    }
  }

  private onProtocolEvent(
    event: ClaudeProtocolEvent,
    activity: NativeActivityState,
  ): void {
    if (this.stopped) return;
    handleProtocolEvent(event, {
      activity,
      events: this.deps.events,
    });
  }

  private assertGeneration(generation: number): void {
    if (this.stopped || this.fence.isFenced) {
      throw new Error('claude-code runtime is stopped');
    }
    if (generation !== this.generation) {
      throw new Error(
        this.status === 'degraded'
          ? 'claude resident child exited'
          : 'claude-code runtime is stopped',
      );
    }
  }

  /**
   * The fence's native teardown. Deliberately not `stop()`: `stop()` publishes
   * `stopping`/`stopped` through the very sink that just proved unusable, so it
   * would only produce a second failure. This closes the resident child and
   * settles in-flight work, and nothing else.
   *
   * It runs synchronously up to its first await, so `stopped` and the bumped
   * generation fence input immediately — a submit arriving after the fatal
   * write is already refused.
   */
  private async terminateForFence(): Promise<void> {
    const wasReady = this.ready;
    this.stopped = true;
    this.ready = false;
    this.generation += 1;
    const session = this.session;
    if (session !== null) {
      // Killing a live child interrupts whatever it was running; the end is
      // reported only once startup completed. A fence firing during durable
      // session/ready publication leaves the card open for Core's failed end
      // carrying the real start error.
      if (wasReady && session.isAlive())
        this.endNativeTurn('interrupted', null);
      // The reference is dropped only once this child's own stop succeeded; a
      // failure propagates to `RuntimeStateFence.terminated()` with the
      // termination authority intact, and leaves the status alone so a later
      // `stop()` cannot read 'stopped' off a child never proved dead.
      await session.stop();
      if (this.session === session) this.session = null;
    }
    this.status = 'stopped';
  }

  private async publishStatus(
    status: AgentRuntimeStatus,
    err?: unknown,
  ): Promise<void> {
    this.status = status;
    await this.fence.publish(() =>
      this.deps.state.publish({
        kind: 'status',
        status,
        ...(err !== undefined ? { lastError: errMessage(err) } : {}),
      }),
    );
  }

  /**
   * Persist a status the caller's own outcome does not depend on, but whose
   * ordering does: `stop` must not resolve before its terminal write lands,
   * because Core keeps this generation's lease valid exactly until stop
   * settles and a detached write would race the revocation that follows.
   *
   * The error is not rethrown. The fence has already made it terminal, and
   * these callers report something else — whether the child terminated, or the
   * original start failure — which a state-write failure does not change.
   */
  private async settleStatus(
    status: AgentRuntimeStatus,
    err?: unknown,
  ): Promise<void> {
    try {
      await this.publishStatus(status, err);
    } catch {
      // Already logged and acted on by the fence.
    }
  }

  /**
   * Record a status on the background paths (turn failure, child exit).
   *
   * Core's durable state is the authority; this field is only the runtime's own
   * lifecycle guard, and it is updated first so the guard stays correct even as
   * the fence closes. The write itself is detached: it
   * must not surface as an unhandled rejection on the shared event loop (#85),
   * and a failure is already terminal through the fence, so there is nothing
   * left for this caller to do about it. The start path awaits `publishStatus`
   * instead, because the ready state must be durable before `start` resolves.
   */
  private setStatus(status: AgentRuntimeStatus, err?: unknown): void {
    // A fenced runtime is terminal: its status is owned by the teardown, and a
    // late background transition must not reopen it.
    if (this.fence.isFenced) return;
    this.status = status;
    this.fence.publishDetached(() =>
      this.deps.state.publish({
        kind: 'status',
        status,
        ...(err !== undefined ? { lastError: errMessage(err) } : {}),
      }),
    );
  }

  private log(
    level: 'info' | 'warn' | 'error',
    msg: string,
    err?: unknown,
  ): void {
    this.logger[level](err !== undefined ? { err } : {}, msg);
  }
}

/**
 * How one submission states what it is, in the CLI's own published vocabulary.
 *
 * A person's input is `origin: { kind: 'human' }` — the kind the CLI documents
 * for what the user typed, and the one it checks where a prompt must be
 * human-typed rather than machine-supplied. Everything else is text the user
 * did not write, which the CLI's documented shape for that is `isSynthetic`
 * with no `origin`.
 *
 * `client_composed` is deliberately NOT set. It is documented to skip the whole
 * turn-start attachment pass — nested `CLAUDE.md` and rules files, skill and
 * tool listings, reminders — not merely `@path` and slash-command expansion.
 * Those attachments are context this runtime's prompts depend on, and no
 * submission is worth losing them for a mention-expansion nicety. The cost is
 * that `@path` and a leading `/` in a composed message are still interpreted;
 * that is the pre-existing behaviour and a separate question.
 *
 * An untriggered submission is left as an ordinary message: no caller stated a
 * reason, so stating one would invent it.
 */
function submissionOrigin(
  trigger: TurnTrigger | undefined,
): SubmissionEnvelope {
  if (trigger === 'user') return { origin: { kind: 'human' } };
  if (trigger === undefined) return {};
  return { isSynthetic: true };
}

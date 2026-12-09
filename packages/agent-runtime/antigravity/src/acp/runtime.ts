import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';

import {
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ClientConnection,
  type NewSessionRequest,
  type PromptRequest,
  type PromptResponse,
  type SessionNotification,
} from '@agentclientprotocol/sdk';
import type {
  AgentRuntime,
  AgentRuntimeCreateContext,
  AgentRuntimeInterruptOutcome,
  AgentRuntimeStartOutcome,
  AgentRuntimeStatus,
  AgentRuntimeSubmissionInput,
  RuntimeAdmission,
  RuntimeSubmissionSettlement,
} from '@excitedjs/dreamux-types';
import { RuntimeStateFence, SupervisedChild } from '@excitedjs/dreamux-utils';

import type { AntigravityConfig } from '../config.js';
import type { AntigravityRuntimeOptions } from '../runtime-options.js';
import { AcpActivity } from './activity.js';

/** Per-turn wire-inactivity timeout (ms) before reaping a stalled ACP child. */
export const ACP_TURN_IDLE_TIMEOUT_MS = 600_000;

type Terminal = PromptResponse['stopReason'];

interface Prompt {
  params: PromptRequest;
  admission: Promise<RuntimeAdmission>;
  admit: (value: RuntimeAdmission) => void;
  settled: Promise<RuntimeSubmissionSettlement>;
  settle: (value: RuntimeSubmissionSettlement) => void;
  terminal: Promise<Terminal | null>;
  end: (value: Terminal | null) => void;
  writeStarted: boolean;
  writeSeq: number;
  admitted: boolean;
  finished: boolean;
  response: Terminal | null;
  responseOrder: number;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** One native ACP process and the session it owns. */
export class AcpRuntime implements AgentRuntime {
  private readonly activity: AcpActivity;
  private readonly fence = new RuntimeStateFence({
    terminate: () => this.terminateForFence(),
    log: (level, message, error) =>
      this.context.logger[level]({ error }, message),
  });
  private child: SupervisedChild | null = null;
  private connection: ClientConnection | null = null;
  private sessionId: string | null;
  private ready = false;
  private stopped = false;
  private startTask: Promise<AgentRuntimeStartOutcome> | null = null;
  private stopTask: Promise<void> | null = null;
  private readonly prompts = new Map<PromptRequest, Prompt>();
  private idleTimer: NodeJS.Timeout | null = null;
  private writeSeq = 0;
  private responseOrder = 0;

  constructor(
    private readonly context: AgentRuntimeCreateContext<AntigravityConfig>,
    private readonly options: AntigravityRuntimeOptions,
  ) {
    this.sessionId = context.identity.sessionId;
    this.activity = new AcpActivity(context.events);
  }

  start(): Promise<AgentRuntimeStartOutcome> {
    if (this.stopped || this.fence.isFenced)
      return Promise.reject(new Error('Antigravity ACP runtime is stopped'));
    if (this.startTask) return this.startTask;
    if (this.ready)
      return Promise.resolve({
        continuity: this.context.identity.sessionId ? 'resumed' : 'fresh',
      });
    const task = this.startRuntime();
    this.startTask = task;
    void task
      .finally(() => {
        if (this.startTask === task) this.startTask = null;
      })
      .catch(() => undefined);
    return task;
  }

  private async startRuntime(): Promise<AgentRuntimeStartOutcome> {
    const prior = this.sessionId;
    await this.publishStatus('starting');
    try {
      this.assertRunning();
      if (this.child) {
        await this.child.stop();
        this.child = null;
        this.assertRunning();
      }
      await mkdir(dirname(this.options.nativeLogPath), { recursive: true });
      this.assertRunning();
      const args = [
        'acp',
        '--stdio',
        '--dangerously-skip-permissions',
        ...(this.options.skillAddDir === null
          ? []
          : ['--add-dir', this.options.skillAddDir]),
        '--log-file',
        this.options.nativeLogPath,
        ...this.context.config.extra_args,
      ];
      const supervised = new SupervisedChild({
        kind: 'spawn',
        command: this.context.config.bin,
        args,
        options: {
          cwd: this.context.cwd,
          env: { ...process.env, ...this.context.config.extra_env },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      });
      this.child = supervised;
      supervised.onExit(({ code, signal }) =>
        this.transportLost(
          new Error(`Antigravity ACP exited (${code ?? signal ?? 'unknown'})`),
        ),
      );
      supervised.onError((error) => this.transportLost(error));
      const child = await supervised.start();
      this.assertRunning();
      if (!child.stdin || !child.stdout || !child.stderr)
        throw new Error('Antigravity ACP stdio is unavailable');
      child.stderr.resume();
      child.stdin.on('error', () => undefined);
      const bytes = new WritableStream<Uint8Array>({
        write: (chunk) =>
          new Promise<void>((resolve, reject) => {
            child.stdin!.write(chunk, (error) =>
              error ? reject(error) : resolve(),
            );
          }),
      });
      const encoded = ndJsonStream(
        bytes,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      );
      const writer = encoded.writable.getWriter();
      const app = client({ name: 'dreamux-antigravity' })
        .onNotification('session/update', ({ params }) => this.onUpdate(params))
        .onRequest('session/request_permission', () => {
          this.context.logger.warn(
            {},
            'rejected Antigravity ACP permission request; permission prompts are unsupported in Dreamux-managed runtimes',
          );
          return {
            outcome: { outcome: 'cancelled' },
          };
        });
      const connection = app.connect({
        readable: encoded.readable,
        writable: new WritableStream({
          write: async (message) => {
            const prompt =
              'method' in message && message.method === 'session/prompt'
                ? this.prompts.get(message.params as PromptRequest)
                : undefined;
            if (this.stopped || this.fence.isFenced)
              throw new Error('Antigravity ACP runtime is stopped');
            if (prompt) {
              prompt.writeStarted = true;
              prompt.writeSeq = ++this.writeSeq;
              this.activity.notePromptWritten(prompt.writeSeq);
            }
            await writer.write(message);
            if (prompt) this.admit(prompt);
          },
        }),
      });
      this.connection = connection;
      void connection.closed.then(() => {
        if (this.connection === connection && !this.stopped) {
          this.transportLost(
            asError(
              connection.signal.reason ?? 'Antigravity ACP connection closed',
            ),
          );
        }
      });
      const initialized = await connection.agent.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { session: { compaction: {} } },
        clientInfo: { name: 'dreamux-antigravity', version: '1.0' },
      });
      this.assertRunning();
      if (initialized.protocolVersion !== PROTOCOL_VERSION)
        throw new Error(
          `Unsupported ACP protocol version ${initialized.protocolVersion}`,
        );
      const mcpServers = this.context.mcpServers.map((server) => ({
        name: server.name,
        command: server.command,
        args: [...server.args],
        env: Object.entries(server.env ?? {}).map(([name, value]) => ({
          name,
          value,
        })),
      }));
      const promptAppend = (this.context.systemPrompt?.append ?? []).join(
        '\n\n',
      );
      // agy 1.5.26+ defaults ACP client-configured MCP servers to lazy loading
      // backed by one shared `<appDataDir>/mcp/<serverName>/` schema cache.
      // Dreamux injects role-scoped catalogs under shared names (`team`,
      // `teammate`, `channel-*`), so opt only Core-selected servers into eager
      // tool declarations without forcing user-configured external MCPs eager.
      const antigravityMeta: Record<string, unknown> = {
        ...(promptAppend === ''
          ? {}
          : { systemPrompt: { append: promptAppend } }),
        ...(mcpServers.length === 0
          ? {}
          : { eagerMcpServers: mcpServers.map((server) => server.name) }),
      };
      const setup: NewSessionRequest = {
        cwd: this.context.cwd,
        mcpServers,
        ...(Object.keys(antigravityMeta).length === 0
          ? {}
          : { _meta: { antigravity: antigravityMeta } }),
      };
      let session: {
        sessionId?: string;
        configOptions?: Array<{ id: string; currentValue: unknown }> | null;
      };
      if (prior !== null) {
        if (!initialized.agentCapabilities?.loadSession)
          throw new Error(
            'Antigravity ACP does not support exact session load',
          );
        session = await connection.agent.request('session/load', {
          ...setup,
          sessionId: prior,
        });
        if (session.sessionId !== undefined && session.sessionId !== prior)
          throw new Error('Antigravity ACP loaded a different session');
        this.sessionId = prior;
      } else {
        const created = await connection.agent.request('session/new', setup);
        if (!created.sessionId)
          throw new Error('Antigravity ACP did not return a session ID');
        this.sessionId = created.sessionId;
        session = created;
      }
      this.assertRunning();
      await this.fence.publish(() =>
        this.context.state.publish({
          kind: 'session',
          sessionId: this.sessionId!,
        }),
      );
      this.assertRunning();
      for (const [configId, value] of [
        ['model', this.context.config.model],
        ['thought_level', this.context.config.effort],
      ] as const) {
        if (value === null) continue;
        const option = session.configOptions?.find(
          (item) => item.id === configId,
        );
        if (option?.currentValue !== value) {
          await connection.agent.request('session/set_config_option', {
            sessionId: this.sessionId,
            configId,
            value,
          });
          this.assertRunning();
        }
      }
      await this.publishStatus('ready');
      this.assertRunning();
      if (
        connection.signal.aborted ||
        child.exitCode !== null ||
        child.signalCode !== null
      ) {
        throw new Error('Antigravity ACP exited during startup');
      }
      this.ready = true;
      return { continuity: prior === null ? 'fresh' : 'resumed' };
    } catch (error) {
      this.connection?.close(error);
      if (this.child) await this.child.stop();
      if (!this.stopped && !this.fence.isFenced)
        await this.settleStatus('degraded', error);
      throw error;
    }
  }

  submit(input: AgentRuntimeSubmissionInput): Promise<RuntimeAdmission> {
    if (this.stopped || this.fence.isFenced)
      return Promise.resolve({ status: 'stopped' });
    if (!this.ready || !this.connection || !this.sessionId)
      return Promise.resolve({
        status: 'failed',
        error: new Error('Antigravity ACP session is not ready'),
      });
    const admission = deferred<RuntimeAdmission>();
    const settlement = deferred<RuntimeSubmissionSettlement>();
    const terminal = deferred<Terminal | null>();
    const params: PromptRequest = {
      sessionId: this.sessionId,
      prompt: [{ type: 'text', text: input.text }],
    };
    const prompt: Prompt = {
      params,
      admission: admission.promise,
      admit: admission.resolve,
      settled: settlement.promise,
      settle: settlement.resolve,
      terminal: terminal.promise,
      end: terminal.resolve,
      writeStarted: false,
      writeSeq: 0,
      admitted: false,
      finished: false,
      response: null,
      responseOrder: 0,
    };
    this.prompts.set(params, prompt);
    // Start the watchdog on the first pending prompt without letting periodic
    // local submissions (e.g. cron) infinitely extend a stalled turn.
    this.ensureIdleTimer();
    const request = this.connection.agent.request('session/prompt', params);
    void request.then(
      (response) => this.onTerminal(prompt, response),
      (error: unknown) => this.onRequestError(prompt, asError(error)),
    );
    return prompt.admission;
  }

  private admit(prompt: Prompt): void {
    if (
      prompt.admitted ||
      prompt.finished ||
      this.stopped ||
      this.fence.isFenced
    )
      return;
    prompt.admitted = true;
    prompt.admit({
      status: 'submitted',
      submission: { settled: prompt.settled },
    });
  }

  private onUpdate(notification: SessionNotification): void {
    if (
      !this.ready ||
      this.stopped ||
      notification.sessionId !== this.sessionId
    )
      return;
    if (this.prompts.size > 0) this.resetIdleTimer();
    this.activity.update(notification);
  }

  private onTerminal(prompt: Prompt, response: PromptResponse): void {
    if (prompt.finished || this.stopped) return;
    const reason = response.stopReason;
    if (
      ![
        'end_turn',
        'max_tokens',
        'max_turn_requests',
        'refusal',
        'cancelled',
      ].includes(reason)
    ) {
      this.onRequestError(
        prompt,
        new Error('Antigravity ACP returned an invalid stop reason'),
      );
      return;
    }
    this.admit(prompt);
    if (!prompt.admitted) return;
    prompt.response = reason;
    prompt.responseOrder = ++this.responseOrder;
    // Only `end_turn` can represent an early handoff into a concurrent prompt.
    // A confirmed non-`end_turn` stop reason settles immediately if another
    // written prompt is still pending, so a later `end_turn` cannot overwrite
    // cancellation or failure; when no written prompt remains open, it settles
    // the whole handed-off wave together.
    if (reason !== 'end_turn') {
      const written = this.writtenPrompts();
      const remaining = written.filter((item) => item !== prompt);
      if (remaining.some((item) => item.response === null)) {
        const minRemainingWriteSeq = Math.min(
          ...remaining.map((item) => item.writeSeq),
        );
        const completion = this.activity.finishPartialTurn(
          reason,
          minRemainingWriteSeq,
        );
        this.finish(
          prompt,
          completion === null
            ? { kind: 'stopped' }
            : { kind: 'completion', completion },
          reason,
        );
      } else {
        this.finishNativeTerminal(written, reason);
      }
      this.syncIdleTimer(true);
      return;
    }
    this.maybeFinishWave();
    this.syncIdleTimer(true);
  }

  private writtenPrompts(): Prompt[] {
    return [...this.prompts.values()].filter((prompt) => prompt.writeStarted);
  }

  private maybeFinishWave(): void {
    const written = this.writtenPrompts();
    if (written.length === 0) return;
    if (written.some((prompt) => prompt.response === null)) return;
    const selected = written.reduce((latest, prompt) =>
      prompt.responseOrder > latest.responseOrder ? prompt : latest,
    );
    this.finishNativeTerminal(written, selected.response!);
  }

  private finishNativeTerminal(
    members: readonly Prompt[],
    reason: Terminal,
  ): void {
    const completion = this.activity.finishTurn(reason);
    for (const member of members)
      this.finish(
        member,
        completion === null
          ? { kind: 'stopped' }
          : { kind: 'completion', completion },
        reason,
      );
  }

  private onRequestError(prompt: Prompt, error: Error): void {
    if (prompt.finished) return;
    // A matching JSON-RPC error proves the child received the write even if
    // Node has not yet invoked its stdio callback.
    if (error instanceof RequestError && prompt.writeStarted)
      this.admit(prompt);
    const wasAdmitted = prompt.admitted;
    if (!wasAdmitted) {
      prompt.admit(
        prompt.writeStarted
          ? { status: 'ambiguous', error }
          : { status: 'failed', error },
      );
    }
    if (!this.ready || this.stopped || !prompt.writeStarted) {
      this.finish(prompt, { kind: 'failed', error }, null);
      this.syncIdleTimer(error instanceof RequestError);
      return;
    }
    const otherWritten = this.writtenPrompts().filter(
      (item) => item !== prompt,
    );
    const otherOpen = otherWritten.some((item) => item.response === null);
    if (otherOpen) {
      // Another written prompt is still active (e.g. a second prompt rejected
      // while the first is waiting on permission, or an earlier prompt failed
      // while a later prompt continues): fail only this prompt, keep the
      // active turn open, and discard any prefix emitted before the earliest
      // remaining wave member began writing.
      const minRemainingWriteSeq = Math.min(
        ...otherWritten.map((item) => item.writeSeq),
      );
      this.activity.discardTextBefore(minRemainingWriteSeq);
      this.finish(prompt, { kind: 'failed', error }, null);
      this.syncIdleTimer(error instanceof RequestError);
      return;
    }
    if (otherWritten.length > 0) {
      // Earlier written prompt(s) handed off with early `end_turn` into this
      // prompt, which then failed with a JSON-RPC error: fail the whole wave
      // rather than fabricating completion for the handed-off predecessors.
      this.activity.finishFailed(error.message);
      for (const item of otherWritten) {
        this.finish(item, { kind: 'failed', error }, null);
      }
      this.finish(prompt, { kind: 'failed', error }, null);
      this.syncIdleTimer(error instanceof RequestError);
      return;
    }
    if (wasAdmitted) {
      // Core only synthesizes `turn.ended` for non-`submitted` admissions, so
      // an admitted sole prompt that fails with RequestError must close its
      // live display card without emitting `turn.result`.
      this.activity.finishFailed(error.message);
    }
    this.finish(prompt, { kind: 'failed', error }, null);
    this.syncIdleTimer(error instanceof RequestError);
  }

  private finish(
    prompt: Prompt,
    settlement: RuntimeSubmissionSettlement,
    terminal: Terminal | null,
  ): void {
    if (prompt.finished) return;
    prompt.finished = true;
    this.prompts.delete(prompt.params);
    prompt.end(terminal);
    prompt.settle(settlement);
    if (this.prompts.size === 0) this.activity.reset();
  }

  private ensureIdleTimer(): void {
    if (this.idleTimer !== null) return;
    this.resetIdleTimer();
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    if (!this.ready || this.stopped || this.prompts.size === 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.ready || this.stopped || this.prompts.size === 0) return;
      this.transportLost(
        new Error('Antigravity ACP turn timed out without wire progress'),
      );
    }, ACP_TURN_IDLE_TIMEOUT_MS);
    this.idleTimer.unref();
  }

  private syncIdleTimer(wireProgress: boolean): void {
    if (this.prompts.size === 0) this.clearIdleTimer();
    else if (wireProgress) this.resetIdleTimer();
    else this.ensureIdleTimer();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer === null) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  async interrupt(): Promise<AgentRuntimeInterruptOutcome> {
    if (
      this.stopped ||
      !this.connection ||
      !this.sessionId ||
      this.prompts.size === 0
    )
      return { status: 'idle' };
    const pending = new Set(
      [...this.prompts.values()].map((prompt) => prompt.terminal),
    );
    await this.connection.agent.notify('session/cancel', {
      sessionId: this.sessionId,
    });
    while (pending.size) {
      const { promise, terminal } = await Promise.race(
        [...pending].map((promise) =>
          promise.then((terminal) => ({ promise, terminal })),
        ),
      );
      if (terminal === 'cancelled') return { status: 'interrupted' };
      pending.delete(promise);
    }
    return { status: 'idle' };
  }

  stop(): Promise<void> {
    if (this.stopTask) return this.stopTask;
    const wasReady = this.ready;
    this.stopped = true;
    this.ready = false;
    this.clearIdleTimer();
    this.convergePrompts();
    if (wasReady)
      this.context.events({
        kind: 'turn.ended',
        occurredAt: Date.now(),
        status: 'interrupted',
        reason: null,
      });
    const task = this.stopRuntime();
    this.stopTask = task;
    void task.catch(() => {
      if (this.stopTask === task) this.stopTask = null;
    });
    return task;
  }

  private async stopRuntime(): Promise<void> {
    if (this.fence.isFenced) {
      await this.fence.terminated();
      return;
    }
    this.connection?.close();
    await this.settleStatus('stopping');
    await this.child?.stop();
    await this.startTask?.catch(() => undefined);
    await this.settleStatus('stopped');
  }

  private async terminateForFence(): Promise<void> {
    this.stopped = true;
    this.ready = false;
    this.clearIdleTimer();
    this.convergePrompts();
    this.connection?.close();
    await this.child?.stop();
  }

  private convergePrompts(): void {
    for (const prompt of [...this.prompts.values()]) {
      if (!prompt.admitted) {
        prompt.admit(
          prompt.writeStarted
            ? {
                status: 'ambiguous',
                error: new Error('Antigravity ACP stopped during write'),
              }
            : { status: 'stopped' },
        );
      }
      this.finish(prompt, { kind: 'stopped' }, null);
    }
    this.activity.reset();
  }

  private transportLost(error: Error): void {
    if (this.stopped || !this.ready) return;
    this.ready = false;
    this.clearIdleTimer();
    for (const prompt of [...this.prompts.values()]) {
      if (!prompt.admitted) {
        prompt.admit(
          prompt.writeStarted
            ? { status: 'ambiguous', error }
            : { status: 'failed', error },
        );
      }
      this.finish(prompt, { kind: 'failed', error }, null);
    }
    this.activity.reset();
    this.context.events({
      kind: 'turn.ended',
      occurredAt: Date.now(),
      status: 'interrupted',
      reason: error.message,
    });
    this.connection?.close(error);
    void this.child?.stop().catch((stopError: unknown) => {
      this.context.logger.error(
        { error: stopError },
        'Antigravity ACP child cleanup failed',
      );
    });
    this.fence.publishDetached(() =>
      this.context.state.publish({
        kind: 'status',
        status: 'degraded',
        lastError: error.message,
      }),
    );
  }

  private assertRunning(): void {
    this.fence.assertOpen();
    if (this.stopped) throw new Error('Antigravity ACP runtime is stopped');
  }

  private async publishStatus(status: AgentRuntimeStatus): Promise<void> {
    await this.fence.publish(() =>
      this.context.state.publish({ kind: 'status', status }),
    );
  }

  private async settleStatus(
    status: AgentRuntimeStatus,
    error?: unknown,
  ): Promise<void> {
    try {
      await this.fence.publish(() =>
        this.context.state.publish({
          kind: 'status',
          status,
          ...(error === undefined ? {} : { lastError: asError(error).message }),
        }),
      );
    } catch {
      // The state fence owns failure and teardown.
    }
  }
}

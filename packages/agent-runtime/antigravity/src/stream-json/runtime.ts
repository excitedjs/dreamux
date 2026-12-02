import type { ChildProcess } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import type {
  AgentRuntime,
  AgentRuntimeCreateContext,
  AgentRuntimeInterruptOutcome,
  AgentRuntimeStartOutcome,
  AgentRuntimeStatus,
  AgentRuntimeSubmissionInput,
  JsonSchema,
  RuntimeAdmission,
  RuntimeCompletion,
  RuntimeSubmissionSettlement,
} from '@excitedjs/dreamux-types';
import {
  RuntimeStateFence,
  SupervisedChild,
  withEnvironmentOverrides,
} from '@excitedjs/dreamux-utils';

import type { AntigravityConfig } from '../config.js';
import type { AntigravityRuntimeOptions } from '../runtime-options.js';
import {
  encodeUserMessage,
  LineBuffer,
  parseStreamEvent,
  type StreamResultEvent,
} from './protocol.js';

const STDERR_TAIL_MAX_CHARS = 4096;

interface PendingTurn {
  admission: Promise<RuntimeAdmission>;
  admit: (value: RuntimeAdmission) => void;
  settled: Promise<RuntimeSubmissionSettlement>;
  settle: (value: RuntimeSubmissionSettlement) => void;
  admitted: boolean;
  finished: boolean;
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

/**
 * Resident `agy --input-format stream-json --output-format stream-json`
 * runtime used when a session binds an `outputSchema`.
 */
export class StreamJsonRuntime implements AgentRuntime {
  private readonly fence = new RuntimeStateFence({
    terminate: () => this.terminateForFence(),
    log: (level, message, error) =>
      this.context.logger[level]({ error }, message),
  });
  private child: SupervisedChild | null = null;
  private proc: ChildProcess | null = null;
  private sessionId: string | null;
  private sessionMismatchError: Error | null = null;
  private startupResultError: string | null = null;
  private sessionPublish: Promise<void> = Promise.resolve();
  private terminalChain: Promise<void> = Promise.resolve();
  private stderrTail = '';
  private readonly pending: PendingTurn[] = [];
  private readonly draining = new Set<PendingTurn>();
  private ready = false;
  private stopped = false;
  private startTask: Promise<AgentRuntimeStartOutcome> | null = null;
  private stopTask: Promise<void> | null = null;

  constructor(
    private readonly context: AgentRuntimeCreateContext<AntigravityConfig>,
    private readonly options: AntigravityRuntimeOptions,
    private readonly outputSchema: JsonSchema,
  ) {
    this.sessionId = context.identity.sessionId;
  }

  start(): Promise<AgentRuntimeStartOutcome> {
    if (this.stopped || this.fence.isFenced) {
      return Promise.reject(
        new Error('Antigravity stream-json runtime is stopped'),
      );
    }
    if (this.startTask) return this.startTask;
    if (this.ready) {
      return Promise.resolve({
        continuity: this.context.identity.sessionId ? 'resumed' : 'fresh',
      });
    }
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
    this.startupResultError = null;
    this.stderrTail = '';
    await this.publishStatus('starting');
    let supervised: SupervisedChild | null = null;
    try {
      this.assertRunning();
      if (this.child) {
        await this.child.stop();
        this.child = null;
        this.proc = null;
        this.assertRunning();
      }
      await mkdir(dirname(this.options.nativeLogPath), { recursive: true });
      this.assertRunning();

      const args = [
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--json-schema',
        JSON.stringify(this.outputSchema),
        '--dangerously-skip-permissions',
        ...(this.options.skillAddDir === null
          ? []
          : ['--add-dir', this.options.skillAddDir]),
        '--log-file',
        this.options.nativeLogPath,
        ...(prior === null ? [] : ['--conversation', prior]),
        ...(this.context.config.model === null
          ? []
          : ['--model', this.context.config.model]),
        ...(this.context.config.effort === null
          ? []
          : ['--effort', this.context.config.effort]),
        ...this.context.config.extra_args,
      ];
      supervised = new SupervisedChild({
        kind: 'spawn',
        command: this.context.config.bin,
        args,
        options: {
          cwd: this.context.cwd,
          env: withEnvironmentOverrides(
            process.env,
            this.context.config.extra_env,
          ),
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      });
      this.child = supervised;
      const current = supervised;
      supervised.onExit((exit) => {
        this.transportLost(
          current,
          this.formatExitError('', exit.code, exit.signal),
        );
      });
      supervised.onError((error) => this.transportLost(current, error));

      const proc = await supervised.start();
      this.proc = proc;
      this.assertRunning();
      if (!proc.stdin || !proc.stdout || !proc.stderr) {
        throw new Error('Antigravity stream-json stdio is unavailable');
      }
      proc.stdin.on('error', () => undefined);

      const decoder = new StringDecoder('utf8');
      const lines = new LineBuffer();
      let flushed = false;
      const finishStdout = () => {
        if (flushed) return;
        flushed = true;
        const tail = decoder.end();
        if (tail.length > 0) {
          for (const line of lines.push(tail)) this.handleLine(line);
        }
        const rest = lines.flush();
        if (rest !== null) this.handleLine(rest);
      };
      proc.stdout.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
        for (const line of lines.push(text)) this.handleLine(line);
      });
      proc.stdout.once('end', finishStdout);
      proc.stdout.once('close', finishStdout);

      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk: string) => {
        const combined = this.stderrTail + chunk;
        this.stderrTail =
          combined.length > STDERR_TAIL_MAX_CHARS
            ? combined.slice(-STDERR_TAIL_MAX_CHARS)
            : combined;
      });

      if (prior !== null) {
        await this.fence.publish(() =>
          this.context.state.publish({ kind: 'session', sessionId: prior }),
        );
        this.assertRunning();
      }
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw this.formatExitError(
          ' during startup',
          proc.exitCode,
          proc.signalCode,
        );
      }
      await this.publishStatus('ready');
      this.assertRunning();
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw this.formatExitError(
          ' during startup',
          proc.exitCode,
          proc.signalCode,
        );
      }
      this.ready = true;
      return { continuity: prior === null ? 'fresh' : 'resumed' };
    } catch (error) {
      this.closeStdio();
      let finalError: unknown = error;
      if (supervised && this.child === supervised) {
        try {
          await supervised.stop();
          if (this.child === supervised) {
            this.child = null;
            this.proc = null;
          }
        } catch (stopError: unknown) {
          finalError = new AggregateError(
            [error, stopError],
            'Antigravity stream-json start failed and child cleanup failed',
          );
        }
      }
      if (!this.stopped && !this.fence.isFenced) {
        await this.settleStatus('degraded', finalError);
      }
      throw finalError;
    }
  }

  submit(input: AgentRuntimeSubmissionInput): Promise<RuntimeAdmission> {
    if (this.stopped || this.fence.isFenced) {
      return Promise.resolve({ status: 'stopped' });
    }
    const stdin = this.proc?.stdin;
    if (!this.ready || !stdin || stdin.destroyed || stdin.writableEnded) {
      return Promise.resolve({
        status: 'failed',
        error: new Error('Antigravity stream-json runtime is not ready'),
      });
    }
    const admission = deferred<RuntimeAdmission>();
    const settlement = deferred<RuntimeSubmissionSettlement>();
    const turn: PendingTurn = {
      admission: admission.promise,
      admit: admission.resolve,
      settled: settlement.promise,
      settle: settlement.resolve,
      admitted: false,
      finished: false,
    };
    this.pending.push(turn);
    const payload = encodeUserMessage(input.text);
    try {
      stdin.write(payload, 'utf8', (error) => {
        if (error) {
          this.failPendingTurn(turn, asError(error));
          return;
        }
        this.admit(turn);
      });
    } catch (error) {
      this.failPendingTurn(turn, asError(error));
    }
    return turn.admission;
  }

  async interrupt(): Promise<AgentRuntimeInterruptOutcome> {
    if (
      this.stopped ||
      this.fence.isFenced ||
      !this.ready ||
      this.pending.length === 0
    ) {
      return { status: 'idle' };
    }
    throw new Error(
      'Antigravity stream-json runtime does not support mid-turn interrupt',
    );
  }

  stop(): Promise<void> {
    if (this.stopTask) return this.stopTask;
    const wasReady = this.ready;
    this.stopped = true;
    this.ready = false;
    this.convergePending();
    if (wasReady) {
      this.context.events({
        kind: 'turn.ended',
        occurredAt: Date.now(),
        status: 'interrupted',
        reason: null,
      });
    }
    const task = this.stopRuntime();
    this.stopTask = task;
    void task.catch(() => {
      if (this.stopTask === task) this.stopTask = null;
    });
    return task;
  }

  private async stopRuntime(): Promise<void> {
    if (this.fence.isFenced) {
      let fatal: unknown = null;
      try {
        await this.fence.terminated();
      } catch (error: unknown) {
        fatal = error;
      }
      if (fatal !== null && this.child !== null) {
        const child = this.child;
        await child.stop();
        if (this.child === child) {
          this.child = null;
          this.proc = null;
        }
      }
      return;
    }
    this.closeStdio();
    await this.settleStatus('stopping');
    const beforeJoin = this.child;
    await beforeJoin?.stop();
    await this.startTask?.catch(() => undefined);
    if (this.child && this.child !== beforeJoin) {
      await this.child.stop();
    }
    this.child = null;
    this.proc = null;
    await this.settleStatus('stopped');
  }

  private async terminateForFence(): Promise<void> {
    const wasReady = this.ready;
    this.stopped = true;
    this.ready = false;
    this.convergePending();
    if (wasReady) {
      this.context.events({
        kind: 'turn.ended',
        occurredAt: Date.now(),
        status: 'interrupted',
        reason: null,
      });
    }
    this.closeStdio();
    const child = this.child;
    if (child !== null) {
      await child.stop();
      if (this.child === child) {
        this.child = null;
        this.proc = null;
      }
    }
  }

  private closeStdio(): void {
    const proc = this.proc;
    if (!proc) return;
    const { stdin, stdout, stderr } = proc;
    if (stdin && !stdin.destroyed && !stdin.writableEnded) {
      try {
        stdin.end();
      } catch {
        // Ignore broken-pipe errors during shutdown.
      }
    }
    if (stdout && !stdout.destroyed) stdout.destroy();
    if (stderr && !stderr.destroyed) stderr.destroy();
  }

  private handleLine(line: string): void {
    if (this.stopped || this.fence.isFenced) return;
    const parsed = parseStreamEvent(line);
    if (parsed.kind === 'init') {
      if (parsed.conversationId !== null) {
        this.observeConversationId(parsed.conversationId);
      }
      return;
    }
    if (parsed.kind === 'result') {
      if (!this.ready) {
        if (parsed.status !== 'SUCCESS' && parsed.error !== null) {
          this.startupResultError ??= parsed.error;
        }
        return;
      }
      const turn = this.pending.shift() ?? null;
      if (turn !== null) {
        this.draining.add(turn);
        if (!turn.admitted) this.admit(turn);
      }
      this.terminalChain = this.terminalChain
        .then(() => this.handleResult(parsed, turn))
        .catch((error: unknown) => {
          this.context.logger.error(
            { error },
            'Antigravity stream-json result handling failed',
          );
        });
      return;
    }
    if (parsed.kind === 'parse_error') {
      this.context.logger.debug(
        { raw: parsed.raw },
        'ignored non-JSON line from Antigravity stream-json stdout',
      );
    }
  }

  private observeConversationId(id: string): Error | null {
    if (this.sessionId === null) {
      this.sessionId = id;
      const publish = this.fence
        .publish(() =>
          this.context.state.publish({ kind: 'session', sessionId: id }),
        )
        .catch(() => undefined);
      this.sessionPublish = this.sessionPublish.then(() => publish);
      return null;
    }
    if (this.sessionId !== id) {
      const mismatch = new Error(
        'Antigravity stream-json returned a conversation id that differs from the pinned session',
      );
      this.sessionMismatchError ??= mismatch;
      return mismatch;
    }
    return null;
  }

  private async handleResult(
    event: StreamResultEvent,
    turn: PendingTurn | null,
  ): Promise<void> {
    try {
      if (
        !this.ready ||
        this.stopped ||
        this.fence.isFenced ||
        (turn !== null && turn.finished)
      ) {
        return;
      }
      const mismatch =
        (event.conversationId !== null
          ? this.observeConversationId(event.conversationId)
          : null) ?? this.sessionMismatchError;
      await this.sessionPublish;
      if (
        !this.ready ||
        this.stopped ||
        this.fence.isFenced ||
        (turn !== null && turn.finished)
      ) {
        return;
      }

      const interrupted =
        event.status === 'INTERRUPTED' ||
        event.status === 'CANCELED' ||
        event.finishedReason === 'interrupted';
      if (interrupted) {
        this.context.events({
          kind: 'turn.ended',
          occurredAt: Date.now(),
          status: 'interrupted',
          reason: null,
        });
        if (turn !== null) {
          this.finishTurn(turn, { kind: 'stopped' });
        }
        return;
      }

      let completion: RuntimeCompletion;
      if (mismatch !== null) {
        completion = Object.freeze({ status: 'failed', error: mismatch });
      } else if (event.status !== 'SUCCESS') {
        completion = Object.freeze({
          status: 'failed',
          error: new Error(
            event.error ??
              `Antigravity stream-json turn ended with status ${event.status ?? 'unknown'}`,
          ),
        });
      } else if (
        !event.hasStructuredOutput ||
        event.structuredOutputJson === null
      ) {
        completion = Object.freeze({
          status: 'failed',
          error: new Error(
            'Antigravity stream-json turn did not return structured_output for a --json-schema session',
          ),
        });
      } else {
        completion = Object.freeze({
          status: 'completed',
          resultText: event.structuredOutputJson,
        });
      }

      this.context.events({ kind: 'turn.result', completion });
      this.context.events({
        kind: 'turn.ended',
        occurredAt: Date.now(),
        status: completion.status,
        reason:
          completion.status === 'failed' ? completion.error.message : null,
      });
      if (turn !== null) {
        this.finishTurn(turn, { kind: 'completion', completion });
      }
    } finally {
      if (turn !== null) this.draining.delete(turn);
    }
  }

  private transportLost(supervised: SupervisedChild, error: Error): void {
    if (this.child !== supervised || this.stopped || !this.ready) return;
    this.ready = false;
    this.closeStdio();
    for (const turn of [...this.draining, ...this.pending.splice(0)]) {
      this.draining.delete(turn);
      this.failPendingTurn(turn, error);
    }
    this.context.events({
      kind: 'turn.ended',
      occurredAt: Date.now(),
      status: 'interrupted',
      reason: error.message,
    });
    void supervised
      .stop()
      .then(() => {
        if (this.child === supervised) {
          this.child = null;
          this.proc = null;
        }
      })
      .catch((stopError: unknown) => {
        this.context.logger.error(
          { error: stopError },
          'Antigravity stream-json child cleanup failed',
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

  private admit(turn: PendingTurn): void {
    if (turn.admitted || turn.finished || this.stopped || this.fence.isFenced) {
      return;
    }
    turn.admitted = true;
    turn.admit({
      status: 'submitted',
      submission: { settled: turn.settled },
    });
  }

  private failPendingTurn(turn: PendingTurn, error: Error): void {
    if (turn.finished) return;
    const index = this.pending.indexOf(turn);
    if (index >= 0) this.pending.splice(index, 1);
    this.draining.delete(turn);
    if (!turn.admitted) {
      turn.admitted = true;
      turn.admit({ status: 'ambiguous', error });
    }
    this.finishTurn(turn, { kind: 'failed', error });
  }

  private convergePending(): void {
    for (const turn of [...this.draining, ...this.pending.splice(0)]) {
      this.draining.delete(turn);
      if (!turn.admitted) {
        turn.admitted = true;
        turn.admit({
          status: 'ambiguous',
          error: new Error('Antigravity stream-json stopped during write'),
        });
      }
      this.finishTurn(turn, { kind: 'stopped' });
    }
  }

  private finishTurn(
    turn: PendingTurn,
    settlement: RuntimeSubmissionSettlement,
  ): void {
    if (turn.finished) return;
    turn.finished = true;
    turn.settle(settlement);
  }

  private formatExitError(
    phase: '' | ' during startup',
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Error {
    const detail = this.startupResultError ?? this.stderrTail.trim();
    const base = `Antigravity stream-json exited${phase} (${code ?? signal ?? 'unknown'})`;
    return new Error(detail ? `${base}: ${detail}` : base);
  }

  private assertRunning(): void {
    this.fence.assertOpen();
    if (this.stopped) {
      throw new Error('Antigravity stream-json runtime is stopped');
    }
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

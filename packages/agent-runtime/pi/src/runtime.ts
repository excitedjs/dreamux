import { createWriteStream, type WriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type {
  AgentRuntime,
  AgentRuntimeCreateContext,
  AgentRuntimeInterruptOutcome,
  AgentRuntimeStartOutcome,
  AgentRuntimeStatus,
  AgentRuntimeSubmissionInput,
  RuntimeAdmission,
} from '@excitedjs/dreamux-types';
import { RuntimeStateFence, SupervisedChild } from '@excitedjs/dreamux-utils';

import { buildPiRpcArgs, serializePiMcpServers } from './args.js';
import type { PiConfig } from './config.js';
import {
  DREAMUX_PI_MCP_SERVERS_ENV,
  DREAMUX_PI_OUTPUT_SCHEMA_ENV,
} from './mcp-extension.js';
import { findPiSessionFile, piSpawnEnv } from './paths.js';
import { PiRpcClient } from './rpc.js';

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function normalizedSystemPromptAppend(
  append: readonly string[] | undefined,
): readonly string[] | undefined {
  const nonEmpty = (append ?? []).filter((fragment) => fragment !== '');
  return nonEmpty.length > 0 ? nonEmpty : undefined;
}

/**
 * Resident `AgentRuntime` backed by one `pi --mode rpc` subprocess.
 *
 * Owns child supervision (`SupervisedChild`), exact session resume validation,
 * leased state publication (`RuntimeStateFence`), and stop/admission
 * convergence. Retains the `SupervisedChild` handle until process-tree
 * termination is confirmed so retries act on the same native authority.
 */
export class PiRuntime implements AgentRuntime {
  private readonly stderrLogPath: string;
  private readonly fence = new RuntimeStateFence({
    terminate: () => this.terminateForFence(),
    log: (level, message, error) =>
      this.context.logger[level]({ error }, message),
  });
  private child: SupervisedChild | null = null;
  private childStdinEnd: (() => void) | null = null;
  private rpc: PiRpcClient | null = null;
  private stderrStream: WriteStream | null = null;
  private sessionId: string | null;
  private readonly resumed: boolean;
  private ready = false;
  private stopped = false;
  private startTask: Promise<AgentRuntimeStartOutcome> | null = null;
  private stopTask: Promise<void> | null = null;
  private childStopTask: {
    readonly child: SupervisedChild;
    readonly task: Promise<void>;
  } | null = null;
  private readonly pendingAdmissions = new Set<Promise<RuntimeAdmission>>();

  constructor(private readonly context: AgentRuntimeCreateContext<PiConfig>) {
    this.sessionId = context.identity.sessionId;
    this.resumed = context.identity.sessionId !== null;
    this.stderrLogPath = join(
      context.paths.logsDir(),
      'pi',
      `${context.identity.runtimeId}.stderr.log`,
    );
  }

  start(): Promise<AgentRuntimeStartOutcome> {
    if (this.stopped || this.fence.isFenced) {
      return Promise.reject(new Error('Pi runtime is stopped'));
    }
    if (this.startTask !== null) return this.startTask;
    if (this.ready) {
      return Promise.resolve({
        continuity: this.resumed ? 'resumed' : 'fresh',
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

  submit(input: AgentRuntimeSubmissionInput): Promise<RuntimeAdmission> {
    if (this.stopped || this.fence.isFenced) {
      return Promise.resolve({ status: 'stopped' });
    }
    const rpc = this.rpc;
    if (!this.ready || rpc === null) {
      return Promise.resolve({
        status: 'failed',
        error: new Error('Pi runtime is not ready'),
      });
    }
    const pending = rpc.submit(input);
    this.pendingAdmissions.add(pending);
    void pending.finally(() => {
      this.pendingAdmissions.delete(pending);
    });
    return pending;
  }

  async interrupt(): Promise<AgentRuntimeInterruptOutcome> {
    if (
      this.stopped ||
      this.fence.isFenced ||
      !this.ready ||
      this.rpc === null
    ) {
      return { status: 'idle' };
    }
    if (!this.rpc.isBusy) {
      return { status: 'idle' };
    }
    await this.rpc.abort();
    return { status: 'interrupted' };
  }

  stop(): Promise<void> {
    if (this.stopTask !== null) return this.stopTask;
    // Synchronously fence new input before awaiting anything.
    const wasReady = this.ready;
    this.stopped = true;
    this.ready = false;
    const task = this.doStop(wasReady);
    this.stopTask = task;
    void task.catch(() => {
      if (this.stopTask === task) this.stopTask = null;
    });
    return task;
  }

  private assertLiveStart(child: SupervisedChild, rpc: PiRpcClient): void {
    if (
      this.stopped ||
      this.fence.isFenced ||
      this.child !== child ||
      this.rpc !== rpc ||
      rpc.isClosed
    ) {
      throw new Error('Pi runtime terminated during start');
    }
  }

  private async startRuntime(): Promise<AgentRuntimeStartOutcome> {
    await this.publishStatus('starting');
    let child: SupervisedChild | null = null;
    let rpc: PiRpcClient | null = null;
    let stderrStream: WriteStream | null = null;
    let unexpectedFailure: Error | null = null;
    try {
      const env = piSpawnEnv(this.context.config.extra_env);
      let resumeSessionPath: string | undefined;
      if (this.sessionId !== null) {
        const located = await findPiSessionFile({
          sessionId: this.sessionId,
          cwd: this.context.cwd,
          env,
          extraArgs: this.context.config.extra_args,
        });
        if (located === null) {
          throw new Error(
            `Pi session ${JSON.stringify(this.sessionId)} not found for cwd ${JSON.stringify(this.context.cwd)}`,
          );
        }
        resumeSessionPath = located.path;
      }
      if (this.stopped || this.fence.isFenced) {
        throw new Error('Pi runtime stopped during start');
      }

      const serializedMcp = serializePiMcpServers(this.context.mcpServers);
      const serializedOutputSchema =
        this.context.outputSchema !== undefined
          ? JSON.stringify(this.context.outputSchema)
          : undefined;
      const childEnv: Record<string, string | undefined> = {
        ...env,
        ...(serializedMcp !== undefined
          ? { [DREAMUX_PI_MCP_SERVERS_ENV]: serializedMcp }
          : {}),
        ...(serializedOutputSchema !== undefined
          ? { [DREAMUX_PI_OUTPUT_SCHEMA_ENV]: serializedOutputSchema }
          : {}),
      };
      const args = buildPiRpcArgs({
        config: this.context.config,
        resumeSessionPath,
        mcpServers: this.context.mcpServers,
        outputSchemaEnabled: this.context.outputSchema !== undefined,
        skillSources: this.context.skillSources,
        systemPromptAppend: normalizedSystemPromptAppend(
          this.context.systemPrompt?.append,
        ),
      });

      await mkdir(dirname(this.stderrLogPath), { recursive: true });
      if (this.stopped || this.fence.isFenced) {
        throw new Error('Pi runtime stopped during start');
      }
      stderrStream = createWriteStream(this.stderrLogPath, { flags: 'a' });
      const activeStderrStream = stderrStream;
      stderrStream.on('error', (error) => {
        this.context.logger.warn(
          { error, path: this.stderrLogPath },
          'Pi stderr log stream error',
        );
        if (this.stderrStream === activeStderrStream) {
          this.stderrStream = null;
        }
        activeStderrStream.destroy();
      });
      this.stderrStream = stderrStream;

      child = new SupervisedChild({
        kind: 'spawn',
        command: this.context.config.bin,
        args,
        options: {
          cwd: this.context.cwd,
          env: childEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      });
      this.child = child;

      const proc = await child.start();
      if (proc.stdin === null || proc.stdout === null) {
        throw new Error('Pi RPC child spawned without stdio pipes');
      }
      const stdin = proc.stdin;
      this.childStdinEnd = () => {
        if (!stdin.destroyed && !stdin.writableEnded) {
          stdin.end();
        }
      };
      if (proc.stderr !== null) {
        proc.stderr.on('error', (error) => {
          this.context.logger.warn({ error }, 'Pi stderr pipe error');
        });
        proc.stderr.pipe(stderrStream);
      }

      const activeChild = child;
      let activeRpc!: PiRpcClient;
      rpc = new PiRpcClient(
        proc.stdin,
        proc.stdout,
        this.context.events,
        this.context.logger,
        (error) => {
          unexpectedFailure ??= error;
          this.handleUnexpectedFailure(activeChild, activeRpc, error);
        },
        this.context.outputSchema !== undefined,
      );
      activeRpc = rpc;
      this.rpc = rpc;
      child.onError((error) => {
        unexpectedFailure ??= error;
        this.handleUnexpectedFailure(activeChild, activeRpc, error);
      });
      child.onExit((exit) => {
        const detail =
          exit.signal !== null
            ? `signal ${exit.signal}`
            : `code ${exit.code ?? 'unknown'}`;
        const exitError = new Error(
          `Pi RPC process exited unexpectedly (${detail})`,
        );
        unexpectedFailure ??= exitError;
        this.handleUnexpectedFailure(activeChild, activeRpc, exitError);
      });

      if (this.stopped || this.fence.isFenced) {
        throw new Error('Pi runtime stopped during start');
      }

      const state = await rpc.getState();
      this.assertLiveStart(activeChild, activeRpc);
      if (state.sessionFile === null) {
        throw new Error(
          'Pi started an ephemeral in-memory session without a session file; Dreamux requires persistent sessions',
        );
      }
      if (this.sessionId !== null && state.sessionId !== this.sessionId) {
        throw new Error(
          `Pi resumed session mismatch: expected ${JSON.stringify(this.sessionId)}, got ${JSON.stringify(state.sessionId)}`,
        );
      }
      try {
        await rpc.seedUsageFromStats(state.contextWindow);
      } catch (error) {
        // Transport death during stats seed must abort startup cleanly.
        this.assertLiveStart(activeChild, activeRpc);
        this.context.logger.warn(
          { error },
          'failed seeding Pi cumulative session stats at startup',
        );
      }
      this.assertLiveStart(activeChild, activeRpc);

      this.sessionId = state.sessionId;
      await this.fence.publish(() =>
        this.context.state.publish({
          kind: 'session',
          sessionId: state.sessionId,
        }),
      );
      this.assertLiveStart(activeChild, activeRpc);
      await this.publishStatus('ready');
      this.assertLiveStart(activeChild, activeRpc);
      this.ready = true;
      return { continuity: this.resumed ? 'resumed' : 'fresh' };
    } catch (error) {
      const startError = unexpectedFailure ?? asError(error);
      let rollbackError: unknown = null;
      try {
        await this.rollbackPartialStart(child, rpc, stderrStream);
      } catch (err) {
        rollbackError = err;
      }
      if (!this.stopped && !this.fence.isFenced) {
        await this.publishStatus('degraded', startError.message).catch(
          () => undefined,
        );
      }
      if (rollbackError !== null) {
        throw new AggregateError(
          [startError, asError(rollbackError)],
          `Pi startup failed and child rollback also failed: ${startError.message}`,
        );
      }
      throw startError;
    }
  }

  private async rollbackPartialStart(
    child: SupervisedChild | null,
    rpc: PiRpcClient | null,
    stderrStream: WriteStream | null,
  ): Promise<void> {
    if (rpc !== null) {
      // Failed start never opened a live runtime; let Core's projectFailedEnd
      // close any open display card with the real startup error.
      rpc.closeForStop({ emitTurnEnd: false });
      if (this.rpc === rpc) this.rpc = null;
    }
    this.endChildStdin();
    try {
      // When `stop()` or lease fencing already took ownership (`this.stopped`),
      // leave child termination to `doStop()` / `terminateForFence()` so a
      // failing child is not retried twice inside one public `stop()` call.
      if (child !== null && !this.stopped) {
        await this.stopChildHandle(child);
      }
    } finally {
      if (stderrStream !== null) {
        stderrStream.end();
        if (this.stderrStream === stderrStream) this.stderrStream = null;
      }
    }
  }

  private handleUnexpectedFailure(
    child: SupervisedChild,
    rpc: PiRpcClient,
    error: Error,
  ): void {
    if (this.stopped || this.child !== child) return;
    const wasReady = this.ready;
    this.ready = false;
    rpc.failTransport(error, { emitTurnEnd: wasReady });
    if (this.rpc === rpc) this.rpc = null;
    this.endChildStdin();
    this.closeStderrStream();
    // Retain `this.child` until `SupervisedChild.stop()` confirms detached
    // descendants / Windows job termination; surface cleanup failure in logs.
    void this.stopChildHandle(child).catch((stopError: unknown) => {
      this.context.logger.error(
        { error: stopError },
        'failed terminating Pi child process tree after unexpected exit',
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

  private stopChildHandle(child: SupervisedChild): Promise<void> {
    if (this.child !== child) {
      return child.stop();
    }
    if (this.childStopTask !== null && this.childStopTask.child === child) {
      return this.childStopTask.task;
    }
    const task = child.stop().then(
      () => {
        if (this.child === child) this.child = null;
        if (this.childStopTask?.task === task) this.childStopTask = null;
      },
      (error: unknown) => {
        // Keep `this.child` retained on failure so a subsequent stop() retry
        // operates on the same SupervisedChild handle.
        if (this.childStopTask?.task === task) this.childStopTask = null;
        throw error;
      },
    );
    this.childStopTask = { child, task };
    return task;
  }

  private async doStop(wasReady: boolean): Promise<void> {
    // Initiate native teardown BEFORE awaiting pending start or admissions so
    // any in-flight startup or RPC prompt unblocks immediately.
    const firstChild = this.child;
    let teardownError: unknown = null;
    try {
      await this.teardownNative(wasReady);
    } catch (error) {
      teardownError = error;
    }
    await this.startTask?.catch(() => undefined);
    // Catch a child or RPC created just as start raced with stop, without
    // retrying a child whose stop already failed in this same stop() call.
    if (
      this.rpc !== null ||
      (this.child !== null && this.child !== firstChild)
    ) {
      try {
        await this.teardownNative(false);
      } catch (error) {
        teardownError ??= error;
      }
    }
    await Promise.allSettled([...this.pendingAdmissions]);
    await this.fence.terminated();
    if (teardownError !== null) {
      throw teardownError;
    }
    if (!this.fence.isFenced) {
      await this.fence
        .publish(() =>
          this.context.state.publish({ kind: 'status', status: 'stopped' }),
        )
        .catch(() => undefined);
    }
  }

  private async terminateForFence(): Promise<void> {
    const wasReady = this.ready;
    this.stopped = true;
    this.ready = false;
    await this.teardownNative(wasReady);
  }

  private async teardownNative(emitTurnEnd: boolean): Promise<void> {
    const rpc = this.rpc;
    this.rpc = null;
    if (rpc !== null) {
      rpc.closeForStop({ emitTurnEnd });
    }
    this.endChildStdin();
    const child = this.child;
    if (child !== null) {
      await this.stopChildHandle(child);
    }
    this.closeStderrStream();
  }

  private endChildStdin(): void {
    const end = this.childStdinEnd;
    this.childStdinEnd = null;
    if (end !== null) {
      try {
        end();
      } catch {
        // Ignore already-closed stdin during teardown.
      }
    }
  }

  private closeStderrStream(): void {
    const stream = this.stderrStream;
    this.stderrStream = null;
    if (stream !== null) {
      stream.end();
    }
  }

  private async publishStatus(
    status: AgentRuntimeStatus,
    lastError?: string,
  ): Promise<void> {
    await this.fence.publish(() =>
      this.context.state.publish({
        kind: 'status',
        status,
        ...(lastError !== undefined ? { lastError } : {}),
      }),
    );
  }
}

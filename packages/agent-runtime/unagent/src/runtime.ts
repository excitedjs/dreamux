import { createWriteStream, type WriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { dirname } from 'node:path';

import type {
  AgentRuntime,
  AgentRuntimeCreateContext,
  AgentRuntimeInterruptOutcome,
  AgentRuntimeMcpServer,
  AgentRuntimeStartOutcome,
  AgentRuntimeStatus,
  AgentRuntimeSubmissionInput,
  RuntimeAdmission,
} from '@excitedjs/dreamux-types';
import {
  RuntimeStateFence,
  SupervisedChild,
  unsupportedFeatureError,
} from '@excitedjs/dreamux-utils';

import type { UnagentConfig } from './config.js';
import {
  allocateUnagentSocketPath,
  normalizedUnagentSpawnEnv,
  resolveUnagentPath,
  unagentLogPath,
} from './paths.js';
import {
  UNAGENT_AGENT_TOOL_NAMES,
  type UnagentHostModelOption,
  type UnagentMcpServerOption,
  type UnagentSessionHostOptions,
} from './protocol.js';
import { UnagentRpcClient } from './rpc.js';

const DREAMUX_MCP_PREFIX = 'dreamux-';
const MCP_NAME_SAFE = /[^A-Za-z0-9_-]/g;
const DAEMON_CONNECT_TIMEOUT_MS = 15_000;
const DAEMON_CONNECT_RETRY_MS = 50;

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Derive a unique unAgent-safe MCP server name (`^[A-Za-z0-9][A-Za-z0-9_-]*$`)
 * under the `dreamux-` namespace so Core-injected servers never collide with
 * operator-configured servers in `settings.toml`.
 */
export function buildUnagentMcpServers(
  servers: readonly AgentRuntimeMcpServer[],
): UnagentMcpServerOption[] {
  const used = new Set<string>();
  return servers.map((server, index) => {
    const cleaned = server.name.replace(MCP_NAME_SAFE, '_');
    const base = cleaned.startsWith(DREAMUX_MCP_PREFIX)
      ? cleaned
      : `${DREAMUX_MCP_PREFIX}${cleaned || `server_${index + 1}`}`;
    let name = base;
    let suffix = 2;
    while (used.has(name)) {
      name = `${base}_${suffix}`;
      suffix += 1;
    }
    used.add(name);
    return {
      name,
      config: {
        type: 'stdio',
        command: server.command,
        args: [...server.args],
        env: { ...(server.env ?? {}) },
      },
    };
  });
}

export function buildUnagentHostOptions(
  context: Pick<
    AgentRuntimeCreateContext<UnagentConfig>,
    'systemPrompt' | 'mcpServers' | 'skillSources' | 'outputSchema'
  >,
): {
  hostOptions: UnagentSessionHostOptions | undefined;
  injectedMcpPrefixes: string[];
} {
  const mcpServers = buildUnagentMcpServers(context.mcpServers);
  const skillDirs = [
    ...new Set(
      context.skillSources
        .map((source) => source.path.trim())
        .filter((dir) => dir !== ''),
    ),
  ];
  let systemPrompt: UnagentSessionHostOptions['systemPrompt'];
  if (context.systemPrompt !== undefined) {
    // Per AgentRuntimeSystemPrompt contract, apply at most one form when both
    // are present: prefer `append` so unAgent keeps its native base prompt,
    // falling back to `replace` only when `append` is absent.
    if (
      context.systemPrompt.append !== undefined &&
      context.systemPrompt.append.length > 0
    ) {
      systemPrompt = { append: [...context.systemPrompt.append] };
    } else if (context.systemPrompt.replace !== undefined) {
      systemPrompt = { replace: context.systemPrompt.replace };
    }
  }
  const hasOptions =
    systemPrompt !== undefined ||
    mcpServers.length > 0 ||
    skillDirs.length > 0 ||
    context.outputSchema !== undefined;
  return {
    hostOptions: hasOptions
      ? {
          ...(systemPrompt !== undefined ? { systemPrompt } : {}),
          ...(mcpServers.length > 0 ? { mcpServers } : {}),
          ...(skillDirs.length > 0 ? { skillDirs } : {}),
          ...(context.outputSchema !== undefined
            ? { outputSchema: context.outputSchema }
            : {}),
        }
      : undefined,
    injectedMcpPrefixes: mcpServers.map((server) => `${server.name}.`),
  };
}

export function buildUnagentHostModel(
  config: Pick<UnagentConfig, 'provider' | 'model'>,
): UnagentHostModelOption | undefined {
  if (config.model === null) return undefined;
  if (config.provider !== null) {
    return { provider: config.provider, model: config.model };
  }
  return config.model;
}

export const MAX_ALLOWED_READ_ROOTS = 32;

/**
 * Build the session read-root allowlist: the host cache directory (which holds
 * every dispatcher's downloaded channel attachments, e.g. Feishu
 * feishu-attachments) plus operator-configured roots. Paths are tilde/relative
 * resolved against the session cwd, de-duplicated, and bounded to the unAgent
 * protocol limit of 32 entries.
 */
export function resolveAllowedReadRoots(options: {
  readonly cacheDir: string;
  readonly cwd: string;
  readonly configRoots: readonly string[];
  readonly env?: Parameters<typeof resolveUnagentPath>[2];
}): string[] {
  const { cacheDir, cwd, configRoots, env } = options;
  const roots: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string): void => {
    const trimmed = raw.trim();
    if (trimmed === '') return;
    const resolved = resolveUnagentPath(trimmed, cwd, env);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      roots.push(resolved);
    }
  };
  add(cacheDir);
  for (const root of configRoots) add(root);
  if (roots.length > MAX_ALLOWED_READ_ROOTS) {
    throw new Error(
      'unagent allowed_read_roots must contain at most ' +
        String(MAX_ALLOWED_READ_ROOTS) +
        ' entries after including the host cache directory (got ' +
        String(roots.length) +
        '); reduce allowed_read_roots',
    );
  }
  return roots;
}

export function buildUnagentDaemonArgs(
  config: UnagentConfig,
  socketPath: string,
  cwd: string = globalThis.process.cwd(),
  env: Record<string, string | undefined> = globalThis.process.env,
): string[] {
  const args = ['--socket', socketPath];
  if (config.data_dir !== null) {
    args.push('--data-dir', resolveUnagentPath(config.data_dir, cwd, env));
  }
  if (config.settings !== null) {
    args.push('--settings', resolveUnagentPath(config.settings, cwd, env));
  }
  if (config.profile !== null) {
    args.push('--profile', resolveUnagentPath(config.profile, cwd, env));
  }
  args.push(...config.extra_args);
  return args;
}

function tryConnectOnce(socketPath: string): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = createConnection(socketPath);
    const onConnect = (): void => {
      socket.off('error', onError);
      resolve(socket);
    };
    const onError = (error: Error): void => {
      socket.off('connect', onConnect);
      socket.destroy();
      reject(error);
    };
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

/**
 * Dreamux `AgentRuntime` backed by one dedicated headless `unagent-daemon`
 * subprocess listening on a volatile Unix socket (or Windows named pipe).
 */
export class UnagentRuntime implements AgentRuntime {
  private readonly fence: RuntimeStateFence;
  private readonly resumed: boolean;
  private sessionId: string | null;
  private child: SupervisedChild | null = null;
  private rpc: UnagentRpcClient | null = null;
  private logStream: WriteStream | null = null;
  private socketPath: string | null = null;
  private ready = false;
  private stopped = false;
  private startTask: Promise<AgentRuntimeStartOutcome> | null = null;
  private stopTask: Promise<void> | null = null;
  private childStopTask: {
    readonly child: SupervisedChild;
    readonly task: Promise<void>;
  } | null = null;
  private readonly pendingAdmissions = new Set<Promise<unknown>>();

  constructor(
    private readonly context: AgentRuntimeCreateContext<UnagentConfig>,
  ) {
    this.sessionId = context.identity.sessionId;
    this.resumed = context.identity.sessionId !== null;
    this.fence = new RuntimeStateFence({
      terminate: () => this.terminateForFence(),
      log: (level, message, error) => {
        if (error !== undefined) {
          context.logger[level]({ error }, message);
        } else {
          context.logger[level](message);
        }
      },
    });
  }

  start(): Promise<AgentRuntimeStartOutcome> {
    if (this.stopped || this.fence.isFenced) {
      return Promise.reject(new Error('unAgent runtime is stopped'));
    }
    if (this.startTask === null) {
      this.startTask = this.doStart();
    }
    return this.startTask;
  }

  submit(input: AgentRuntimeSubmissionInput): Promise<RuntimeAdmission> {
    if (this.stopped || this.fence.isFenced) {
      return Promise.resolve({ status: 'stopped' });
    }
    if (!this.ready || this.rpc === null || this.rpc.isClosed) {
      return Promise.resolve({
        status: 'failed',
        error: new Error('unAgent runtime is not ready'),
      });
    }
    const admission = this.rpc.submit(input);
    this.pendingAdmissions.add(admission);
    void admission.finally(() => {
      this.pendingAdmissions.delete(admission);
    });
    return admission;
  }

  async interrupt(): Promise<AgentRuntimeInterruptOutcome> {
    if (
      this.stopped ||
      this.fence.isFenced ||
      !this.ready ||
      this.rpc === null ||
      this.rpc.isClosed
    ) {
      return { status: 'idle' };
    }
    return this.rpc.interrupt();
  }

  stop(): Promise<void> {
    const wasReady = this.ready;
    this.stopped = true;
    this.ready = false;
    if (this.stopTask === null) {
      this.stopTask = this.doStop(wasReady);
    }
    return this.stopTask;
  }

  private assertLiveStart(
    child: SupervisedChild,
    rpc: UnagentRpcClient | null,
  ): void {
    if (this.stopped || this.fence.isFenced) {
      throw new Error('unAgent runtime stopped during start');
    }
    if (this.child !== child || (rpc !== null && this.rpc !== rpc)) {
      throw new Error('unAgent daemon exited during start');
    }
  }

  private async waitForSocket(
    socketPath: string,
    child: SupervisedChild,
    getEarlyFailure: () => Error | null,
  ): Promise<Socket> {
    const deadline = Date.now() + DAEMON_CONNECT_TIMEOUT_MS;
    let lastError: Error | null = null;
    while (Date.now() < deadline) {
      const early = getEarlyFailure();
      if (early !== null) throw early;
      this.assertLiveStart(child, null);
      try {
        return await tryConnectOnce(socketPath);
      } catch (error) {
        lastError = asError(error);
        await delay(DAEMON_CONNECT_RETRY_MS);
      }
    }
    throw new Error(
      `Timed out waiting for unagent-daemon socket ${socketPath}: ${lastError?.message ?? 'no connection'}`,
    );
  }

  private async doStart(): Promise<AgentRuntimeStartOutcome> {
    let child: SupervisedChild | null = null;
    let rpc: UnagentRpcClient | null = null;
    let logStream: WriteStream | null = null;
    let socketPath: string | null = null;
    let unexpectedFailure: Error | null = null;
    try {
      await this.publishStatus('starting');
      if (this.stopped || this.fence.isFenced) {
        throw new Error('unAgent runtime stopped during start');
      }

      socketPath = allocateUnagentSocketPath(
        this.context.paths.runtimeSocketDirs(),
        this.context.identity.runtimeId,
      );
      this.socketPath = socketPath;
      if (process.platform !== 'win32') {
        await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
      }

      const logFile = unagentLogPath(
        this.context.paths.logsDir(),
        this.context.identity.runtimeId,
      );
      await mkdir(dirname(logFile), { recursive: true });
      logStream = createWriteStream(logFile, { flags: 'a' });
      logStream.on('error', (error) => {
        this.context.logger.warn({ error }, 'unAgent daemon log stream error');
      });
      this.logStream = logStream;

      const env = normalizedUnagentSpawnEnv(
        this.context.config.extra_env,
        this.context.cwd,
      );
      const args = buildUnagentDaemonArgs(
        this.context.config,
        socketPath,
        this.context.cwd,
        env,
      );
      child = new SupervisedChild({
        kind: 'spawn',
        command: this.context.config.bin,
        args,
        options: {
          cwd: this.context.cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      });
      this.child = child;
      const proc = await child.start();
      if (proc.stdout !== null) {
        proc.stdout.on('error', () => undefined);
        proc.stdout.pipe(logStream, { end: false });
      }
      if (proc.stderr !== null) {
        proc.stderr.on('error', () => undefined);
        proc.stderr.pipe(logStream, { end: false });
      }

      const activeChild = child;
      child.onError((error) => {
        unexpectedFailure ??= error;
        this.handleUnexpectedFailure(activeChild, this.rpc, error);
      });
      child.onExit((exit) => {
        const detail =
          exit.signal !== null
            ? `signal ${exit.signal}`
            : `code ${exit.code ?? 'unknown'}`;
        const exitError = new Error(
          `unagent-daemon exited unexpectedly (${detail})`,
        );
        unexpectedFailure ??= exitError;
        this.handleUnexpectedFailure(activeChild, this.rpc, exitError);
      });

      const socket = await this.waitForSocket(
        socketPath,
        activeChild,
        () => unexpectedFailure,
      );
      const builtHostOptions = buildUnagentHostOptions(this.context);
      // The host cache root contains every dispatcher's downloaded channel
      // attachments; add it alongside operator-configured read roots.
      const allowedReadRoots = resolveAllowedReadRoots({
        cacheDir: this.context.paths.cacheDir(),
        cwd: this.context.cwd,
        configRoots: this.context.config.allowed_read_roots ?? [],
        env,
      });
      const model = buildUnagentHostModel(this.context.config);
      const reasoningEffort = this.context.config.effort ?? undefined;
      const approval = { mode: this.context.config.approval_mode };
      const hostOverrides: UnagentSessionHostOptions = {
        allowedReadRoots,
        approval,
        ...(model !== undefined ? { model } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      };
      const hostOptions = builtHostOptions.hostOptions
        ? { ...builtHostOptions.hostOptions, ...hostOverrides }
        : hostOverrides;
      const injectedMcpPrefixes = builtHostOptions.injectedMcpPrefixes;
      const autoApprovePrefixes = this.context.config.auto_approve_injected_mcp
        ? injectedMcpPrefixes
        : [];
      // unAgent >= 0.2.0 multi-agent/background coordination tools are exact
      // kernel-bounded names; the switch lets operators restore full deny.
      const autoApproveToolNames = this.context.config.auto_approve_agent_tools
        ? UNAGENT_AGENT_TOOL_NAMES
        : [];

      let activeRpc!: UnagentRpcClient;
      rpc = new UnagentRpcClient(
        socket,
        this.context.events,
        this.context.logger,
        autoApprovePrefixes,
        (error) => {
          unexpectedFailure ??= error;
          this.handleUnexpectedFailure(activeChild, activeRpc, error);
        },
        autoApproveToolNames,
      );
      activeRpc = rpc;
      this.rpc = rpc;

      const init = await rpc.initialize();
      this.assertLiveStart(activeChild, activeRpc);
      if (init.setupRequired) {
        throw new Error(
          'unAgent daemon started in setup mode; configure a valid model in unAgent settings.toml first',
        );
      }
      if (
        hostOptions !== undefined &&
        !init.capabilities.includes('session.options')
      ) {
        throw new Error(
          'Connected unagent-daemon does not advertise required "session.options" capability for per-session systemPrompt/mcpServers/skillDirs injection',
        );
      }
      // approval_mode and allowedReadRoots are host controls. Older daemons
      // advertise session.options but silently ignore the approval policy,
      // which could leave an operator-selected tight mode running under the
      // settings.toml baseline (or allow-all with the sandbox disabled).
      if (!init.capabilities.includes('session.hostControls')) {
        throw new Error(
          'Connected unagent-daemon does not advertise required "session.hostControls" capability for approval_mode/allowed_read_roots; upgrade @unagent/cli to 0.2.x or later',
        );
      }
      if (
        this.context.outputSchema !== undefined &&
        !init.capabilities.includes('turn.outputSchema')
      ) {
        throw unsupportedFeatureError(
          'outputSchema',
          'Connected unagent-daemon does not advertise "turn.outputSchema"; upgrade unAgent to 0.1.8 or later for structured outputSchema support',
        );
      }

      const attached =
        this.sessionId !== null
          ? await rpc.resumeSession(this.sessionId, hostOptions)
          : await rpc.createSession(this.context.cwd, hostOptions);
      this.assertLiveStart(activeChild, activeRpc);
      if (this.sessionId !== null && attached.sessionId !== this.sessionId) {
        throw new Error(
          `unAgent resumed session mismatch: expected ${JSON.stringify(this.sessionId)}, got ${JSON.stringify(attached.sessionId)}`,
        );
      }

      this.sessionId = attached.sessionId;
      await this.fence.publish(() =>
        this.context.state.publish({
          kind: 'session',
          sessionId: attached.sessionId,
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
        await this.rollbackPartialStart(child, rpc, logStream, socketPath);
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
          `unAgent startup failed and child rollback also failed: ${startError.message}`,
        );
      }
      throw startError;
    }
  }

  private async rollbackPartialStart(
    child: SupervisedChild | null,
    rpc: UnagentRpcClient | null,
    logStream: WriteStream | null,
    socketPath: string | null,
  ): Promise<void> {
    if (rpc !== null) {
      // Failed start never opened a live runtime; let Core's projectFailedEnd
      // close any open display card with the real startup error.
      rpc.closeForStop({ emitTurnEnd: false });
      if (this.rpc === rpc) this.rpc = null;
    }
    try {
      if (child !== null && !this.stopped) {
        await this.stopChildHandle(child);
      }
    } finally {
      if (socketPath !== null && process.platform !== 'win32') {
        await rm(socketPath, { force: true }).catch(() => undefined);
      }
      if (logStream !== null) {
        logStream.end();
        if (this.logStream === logStream) this.logStream = null;
      }
    }
  }

  private handleUnexpectedFailure(
    child: SupervisedChild,
    rpc: UnagentRpcClient | null,
    error: Error,
  ): void {
    if (this.stopped || this.child !== child) return;
    const wasReady = this.ready;
    this.ready = false;
    if (rpc !== null) {
      rpc.failTransport(error, { emitTurnEnd: wasReady });
      if (this.rpc === rpc) this.rpc = null;
    }
    this.closeLogStream();
    void this.stopChildHandle(child).catch((stopError: unknown) => {
      this.context.logger.error(
        { error: stopError },
        'failed terminating unagent-daemon after unexpected exit',
      );
    });
    if (this.socketPath !== null && process.platform !== 'win32') {
      const path = this.socketPath;
      void rm(path, { force: true }).catch(() => undefined);
    }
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
        if (this.childStopTask?.task === task) this.childStopTask = null;
        throw error;
      },
    );
    this.childStopTask = { child, task };
    return task;
  }

  private async doStop(wasReady: boolean): Promise<void> {
    const firstChild = this.child;
    let teardownError: unknown = null;
    try {
      await this.teardownNative(wasReady);
    } catch (error) {
      teardownError = error;
    }
    await this.startTask?.catch(() => undefined);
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
      await rpc.shutdownDaemon('dreamux stop', { emitTurnEnd });
      rpc.closeForStop({ emitTurnEnd });
    }
    const child = this.child;
    if (child !== null) {
      await this.stopChildHandle(child);
    }
    const socketPath = this.socketPath;
    this.socketPath = null;
    if (socketPath !== null && process.platform !== 'win32') {
      await rm(socketPath, { force: true }).catch(() => undefined);
    }
    this.closeLogStream();
  }

  private closeLogStream(): void {
    const stream = this.logStream;
    this.logStream = null;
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

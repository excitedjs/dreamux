/**
 * Codex app-server child process supervisor.
 *
 * One process per CodexRuntime; lifecycle bound to the runtime. Spawns
 * `<bin> app-server --listen stdio://` and hands its private stdin/stdout
 * pipes to `CodexRpcClient`, avoiding Unix socket path limits and filesystem
 * rendezvous endpoints across all platforms.
 *
 * Issue #2 "implementation pitfalls": codex CLI is a node wrapper that spawns
 * the Rust binary as a child. Reap must terminate the whole process tree,
 * including the native child, through the shared platform supervisor.
 */

import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  ensureOwnerOnlyDir,
  ensureOwnerOnlyFile,
  removeEmptyLogFile,
  SupervisedChild,
} from '@excitedjs/dreamux-utils';
import type { CodexRpcClientOptions } from './rpc.js';

export interface CodexProcessOptions {
  /** Working directory for the daemon. */
  cwd: string;
  /** Where to log stderr. */
  stderrLogPath: string;
  /** Codex binary path, already resolved by `bin.ts`'s `resolveCodexBinPath`. */
  binPath: string;
  /** Extra args after `app-server --listen stdio://`. */
  extraArgs?: string[];
  /** Environment for the daemon. */
  env?: NodeJS.ProcessEnv;
}

export interface CodexProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export type CodexProcessExitHandler = (exit: CodexProcessExit) => void;

/** A handle to one running codex app-server child process. */
export class CodexProcess {
  readonly cwd: string;
  private supervisor: SupervisedChild | null = null;
  private connection: CodexRpcClientOptions | null = null;
  private _pid: number | null = null;
  private startTask: Promise<void> | null = null;
  private reapTask: Promise<void> | null = null;
  private reapRequested = false;
  private reaped = false;
  private readonly exitHandlers: CodexProcessExitHandler[] = [];

  constructor(private readonly opts: CodexProcessOptions) {
    this.cwd = opts.cwd;
  }

  get pid(): number | null {
    return this._pid;
  }

  get connectionOptions(): CodexRpcClientOptions {
    if (this.connection === null) {
      throw new Error('CodexProcess: no running connection');
    }
    return this.connection;
  }

  onExit(handler: CodexProcessExitHandler): void {
    this.exitHandlers.push(handler);
  }

  /** Spawn the daemon and resolve once its stdio transport is available. */
  async start(): Promise<void> {
    if (this.supervisor !== null || this.startTask !== null) {
      throw new Error('CodexProcess.start: already started');
    }
    this.assertStartAllowed();
    const task = this.startProcess();
    this.startTask = task;
    try {
      await task;
    } finally {
      if (this.startTask === task) this.startTask = null;
    }
  }

  private async startProcess(): Promise<void> {
    const binPath = this.opts.binPath;
    const args = [
      'app-server',
      '--listen',
      'stdio://',
      ...(this.opts.extraArgs ?? []),
    ];

    await mkdir(this.opts.cwd, { recursive: true });
    await ensureOwnerOnlyDir(dirname(this.opts.stderrLogPath));

    // Open the stderr log as a FileHandle and hand its fd to the child. Keeping
    // the handle in a local prevents GC from closing it before spawn; it is
    // closed once the child owns the inherited fd. Stdout carries protocol
    // envelopes rather than logs.
    const logHandles: Array<Awaited<ReturnType<typeof open>>> = [];
    try {
      const stderrHandle = await open(this.opts.stderrLogPath, 'a', 0o600);
      logHandles.push(stderrHandle);
      await ensureOwnerOnlyFile(this.opts.stderrLogPath);
      this.assertStartAllowed();
      const supervisor = new SupervisedChild({
        kind: 'spawn',
        command: binPath,
        args,
        options: {
          cwd: this.opts.cwd,
          env: this.opts.env ?? process.env,
          stdio: ['pipe', 'pipe', stderrHandle.fd],
        },
      });
      supervisor.onError(() => {
        /* daemon-side error, can no longer affect this process */
      });
      supervisor.onExit((exit) => {
        if (this.reapRequested || this.reaped) return;
        for (const handler of this.exitHandlers) {
          try {
            handler(exit);
          } catch {
            /* exit observers must not poison process event dispatch */
          }
        }
      });
      // Publish termination authority before the spawn await. A concurrent
      // reap waits for this start task and can never miss a late child.
      this.supervisor = supervisor;

      try {
        const child = await supervisor.start();
        this.assertStartAllowed();
        const pid = child.pid!;
        this._pid = pid;
        if (child.stdin === null || child.stdout === null) {
          throw new Error('CodexProcess.start: child stdio pipes unavailable');
        }
        this.connection = { stdin: child.stdin, stdout: child.stdout };
        this.assertStartAllowed();
      } catch (error) {
        try {
          await this.terminateSpawnedProcess();
        } catch (stopError) {
          throw new AggregateError(
            [error, stopError],
            'Codex process start failed and termination could not be proved',
          );
        }
        throw error;
      }
    } finally {
      // The child already inherited this descriptor. Parent-side close errors
      // cannot make a successfully supervised child unowned.
      await Promise.all(
        logHandles.map((handle) => handle.close().catch(() => undefined)),
      );
    }
  }

  /** Terminate the supervised process tree. Idempotent. */
  reap(): Promise<void> {
    if (this.reaped) return Promise.resolve();
    if (this.reapTask !== null) return this.reapTask;
    this.reapRequested = true;
    const task = this.reapProcess();
    this.reapTask = task;
    void task.catch(() => {
      if (this.reapTask === task) this.reapTask = null;
    });
    return task;
  }

  private async reapProcess(): Promise<void> {
    // If no supervisor has been published, `reapRequested` is itself the
    // fence: every later pre-spawn seam checks it before creating a child. Do
    // not join an arbitrary filesystem/startup wait that owns no process yet.
    if (this.supervisor !== null) await this.terminateSpawnedProcess();
    this.reaped = true;
  }

  private async terminateSpawnedProcess(): Promise<void> {
    const supervisor = this.supervisor;
    await supervisor?.stop();
    // The child has exited, so its inherited stderr fd is released. Drop the
    // log file when empty (issue #182 logs stage).
    await removeEmptyLogFile(this.opts.stderrLogPath);
    if (this.supervisor === supervisor) {
      this.supervisor = null;
      this.connection = null;
      this._pid = null;
    }
  }

  private assertStartAllowed(): void {
    if (this.reapRequested || this.reaped) {
      throw new Error('CodexProcess.start: stopped during start');
    }
  }
}

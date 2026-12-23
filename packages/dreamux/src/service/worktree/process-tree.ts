import { spawn, type ChildProcess } from 'node:child_process';

/**
 * How one process tree run ended. `output` is the bounded tail of the root's
 * combined stdout and stderr.
 */
export type ProcessTreeOutcome =
  | { readonly kind: 'error'; readonly error: Error; readonly output: string }
  | {
      readonly kind: 'exit';
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly output: string;
    };

/** Brief pipe flush window after a non-zero exit so the output tail is not lost on fast exits. */
const FAILURE_PIPE_FLUSH_MS = 50;

/**
 * Run one command whose whole process tree an abort can end.
 *
 * Settles on the root's `exit`, not on pipe close, so descendants that inherit
 * stdio and outlive a successful root never hold the caller. A normal exit
 * kills nothing: a setup script that daemonizes a helper keeps it.
 *
 * On abort the tree is killed, the root's exit is awaited, and the promise
 * rejects with `signal.reason`. That rejection therefore means the tree has
 * ended, so the caller may remove what it was writing. POSIX runs the root in
 * its own process group and kills the group; Windows walks the still-running
 * tree with `taskkill /T`, because a Job Object would also have to be closed
 * at normal exit, which kills the descendants a successful run left behind.
 *
 * Not `async`: a command that cannot even be spawned throws synchronously, so a
 * caller that does not await the outcome still fails loud on it.
 */
export function runProcessTree(input: {
  readonly command: string;
  readonly args?: readonly string[];
  readonly shell?: boolean;
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
  readonly outputLimit: number;
}): Promise<ProcessTreeOutcome> {
  input.signal?.throwIfAborted();
  const child = spawn(input.command, [...(input.args ?? [])], {
    cwd: input.cwd,
    shell: input.shell ?? false,
    env: input.env ?? process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  return settle(child, input.outputLimit, input.signal);
}

async function settle(
  child: ChildProcess,
  outputLimit: number,
  signal: AbortSignal | undefined,
): Promise<ProcessTreeOutcome> {
  let output = '';
  const append = (chunk: string): void => {
    output += chunk;
    if (output.length > outputLimit) {
      output = output.slice(-outputLimit);
    }
  };
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);

  const pipesClosed = new Promise<void>((resolve) => {
    child.once('close', () => resolve());
    child.once('error', () => resolve());
  });
  const exited = new Promise<
    | { kind: 'error'; error: Error }
    | { kind: 'exit'; code: number | null; signal: NodeJS.Signals | null }
  >((resolve) => {
    child.once('error', (error) => resolve({ kind: 'error', error }));
    child.once('exit', (code, signal) =>
      resolve({ kind: 'exit', code, signal }),
    );
  });

  const abort: { kill: Promise<void> | null } = { kill: null };
  const onAbort = (): void => {
    const kill = killTree(child.pid);
    // Observed now and awaited after exit: a kill that fails leaves a root that
    // may never exit, and its rejection must not surface as unhandled.
    kill.catch(() => undefined);
    abort.kill = kill;
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const ended = await exited;
    if (abort.kill !== null) {
      await abort.kill;
      throw signal?.reason;
    }
    if (ended.kind === 'exit' && ended.code !== 0) {
      await waitBrieflyForPipes(pipesClosed);
    }
    return { ...ended, output };
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

async function waitBrieflyForPipes(pipesClosed: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pipesClosed,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, FAILURE_PIPE_FLUSH_MS);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** End a root's whole process tree; a tree that already ended is not an error. */
async function killTree(pid: number | undefined): Promise<void> {
  if (pid === undefined) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    return;
  }
  const code = await new Promise<number | null>((resolve, reject) => {
    const taskkill = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    taskkill.once('error', reject);
    taskkill.once('exit', (exitCode) => resolve(exitCode));
  });
  // 128: the process was not found, so the tree has already ended.
  if (code !== 0 && code !== 128) {
    throw new Error(`taskkill /T /F failed for pid ${pid} (exit code ${code})`);
  }
}

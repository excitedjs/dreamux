import { spawn, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { DreamuxLogger } from '@excitedjs/dreamux-types';
import {
  describeType,
  errorInfo,
  errorMessage,
  isPlainObject,
  SupervisedChild,
} from '@excitedjs/dreamux-utils';

import { isNotFound } from '../../platform/fs-errors.js';

/** Repository-root JSON config controlling post-worktree setup execution. */
export const WORKTREE_CONFIG_FILENAME = '.dreamux-worktree.json';

/**
 * Raised when a cancelled worktree command or setup process tree could not be
 * proven dead, so callers never silently swallow the stop failure or delete a
 * checkout out from under a still-live process.
 */
export class WorktreeTerminationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WorktreeTerminationError';
  }
}

type WorktreeSetupPlatform = 'darwin' | 'linux' | 'win32';

const SUPPORTED_PLATFORMS: readonly WorktreeSetupPlatform[] = [
  'darwin',
  'linux',
  'win32',
];

const ALLOWED_ROOT_KEYS = new Set<string>(['setup']);
const ALLOWED_SETUP_KEYS = new Set<string>([
  'script',
  'background',
  ...SUPPORTED_PLATFORMS,
]);
const ALLOWED_PLATFORM_KEYS = new Set<string>(['script', 'background']);

/** Bounded UTF-16 character tail kept per script run so noisy installs stay bounded. */
const OUTPUT_TAIL_LIMIT = 4096;

/** Brief pipe flush window after a non-zero exit so stderr tail is not lost on fast exits. */
const FAILURE_PIPE_FLUSH_MS = 50;

interface ResolvedWorktreeSetup {
  readonly script: string;
  readonly background: boolean;
}

interface SetupFields {
  readonly script: string | undefined;
  readonly background: boolean | undefined;
}

type SetupScriptOutcome =
  | { readonly kind: 'error'; readonly error: Error }
  | {
      readonly kind: 'exit';
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    };

/**
 * Read and validate `<sourceRepo>/.dreamux-worktree.json` for `platform`.
 *
 * Returns `null` when the file does not exist, omits `setup`, or resolves to
 * an absent/empty script on `platform`. Malformed JSON, unknown keys, or wrong
 * field types fail loud before Git creates a worktree.
 */
export async function readWorktreeSetup(
  sourceRepo: string,
  platform: NodeJS.Platform = process.platform,
): Promise<ResolvedWorktreeSetup | null> {
  const configPath = join(sourceRepo, WORKTREE_CONFIG_FILENAME);
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`invalid ${configPath}: ${errorMessage(err)}`);
  }

  if (!isPlainObject(parsed)) {
    throw new Error(
      `invalid ${configPath}: root must be an object (got ${describeType(parsed)})`,
    );
  }
  assertAllowedKeys(parsed, ALLOWED_ROOT_KEYS, '', configPath);

  const rawSetup = parsed['setup'];
  if (rawSetup === undefined) return null;
  if (!isPlainObject(rawSetup)) {
    throw new Error(
      `invalid ${configPath}: setup must be an object (got ${describeType(rawSetup)})`,
    );
  }
  assertAllowedKeys(rawSetup, ALLOWED_SETUP_KEYS, 'setup.', configPath);

  const base = readSetupFields(rawSetup, 'setup.', configPath);
  const overrides: Partial<Record<WorktreeSetupPlatform, SetupFields>> = {};
  for (const key of SUPPORTED_PLATFORMS) {
    const rawOverride = rawSetup[key];
    if (rawOverride === undefined) continue;
    if (!isPlainObject(rawOverride)) {
      throw new Error(
        `invalid ${configPath}: setup.${key} must be an object (got ${describeType(rawOverride)})`,
      );
    }
    assertAllowedKeys(
      rawOverride,
      ALLOWED_PLATFORM_KEYS,
      `setup.${key}.`,
      configPath,
    );
    overrides[key] = readSetupFields(rawOverride, `setup.${key}.`, configPath);
  }

  const override = isSupportedPlatform(platform)
    ? overrides[platform]
    : undefined;
  const script = override?.script ?? base.script;
  if (script === undefined || script.trim() === '') return null;
  const background = override?.background ?? base.background ?? false;
  return { script, background };
}

/**
 * Execute a resolved worktree setup script in `worktreePath`.
 *
 * Triggering itself (`spawn()`) is synchronous and fails loud for both modes
 * when the process cannot be created. Once spawned:
 * - Foreground (`background: false`) settles on direct child `exit` (so
 *   descendants inheriting stdio do not block agent launch) and throws on
 *   error, signal, or non-zero exit.
 * - Background (`background: true`) returns immediately and logs completion or
 *   failure asynchronously.
 */
export async function runWorktreeSetup(input: {
  readonly setup: ResolvedWorktreeSetup;
  readonly sourceRepo: string;
  readonly worktreePath: string;
  readonly signal?: AbortSignal | undefined;
  readonly log?: DreamuxLogger | undefined;
}): Promise<void> {
  const { setup, sourceRepo, worktreePath, signal, log } = input;
  if (signal?.aborted) {
    throw setupAbortError(signal.reason, worktreePath);
  }
  const env = {
    ...process.env,
    DREAMUX_SOURCE_REPO: sourceRepo,
    DREAMUX_WORKTREE_PATH: worktreePath,
  };
  const modeLabel = setup.background ? 'background worktree' : 'worktree';
  const baseFields = {
    source_repo: sourceRepo,
    worktree_path: worktreePath,
  };

  let outputTail = '';
  const appendOutput = (chunk: string): void => {
    outputTail += chunk;
    if (outputTail.length > OUTPUT_TAIL_LIMIT) {
      outputTail = outputTail.slice(-OUTPUT_TAIL_LIMIT);
    }
  };
  const attachOutput = (child: ChildProcess): Promise<void> => {
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', appendOutput);
    child.stderr?.on('data', appendOutput);
    return new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once('close', () => resolve());
      child.once('error', () => resolve());
    });
  };

  const reportOutcome = (outcome: SetupScriptOutcome): string | null => {
    const tail = outputTail.trim();
    if (outcome.kind === 'error') {
      log?.warn(
        { ...baseFields, err: errorInfo(outcome.error) },
        `${modeLabel} setup script failed to start`,
      );
      return `worktree setup script failed to start in ${worktreePath}: ${errorMessage(outcome.error)}`;
    }
    if (outcome.code !== 0) {
      const exitDetail =
        outcome.code !== null
          ? `exit code ${outcome.code}`
          : `signal ${outcome.signal ?? 'unknown'}`;
      log?.warn(
        {
          ...baseFields,
          exit_code: outcome.code,
          signal: outcome.signal,
          ...(tail !== '' ? { output_tail: tail } : {}),
        },
        `${modeLabel} setup script failed`,
      );
      return (
        `worktree setup script failed in ${worktreePath} (${exitDetail})` +
        (tail !== '' ? `: ${tail}` : '')
      );
    }
    log?.info(baseFields, `${modeLabel} setup script completed`);
    return null;
  };

  if (setup.background) {
    const child = spawn(setup.script, {
      cwd: worktreePath,
      shell: true,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const pipesClosed = attachOutput(child);
    const exited = new Promise<SetupScriptOutcome>((resolve) => {
      let done = false;
      const finish = (outcome: SetupScriptOutcome): void => {
        if (done) return;
        done = true;
        resolve(outcome);
      };
      child.once('error', (error) => finish({ kind: 'error', error }));
      child.once('exit', (code, signal) =>
        finish({ kind: 'exit', code, signal }),
      );
    });
    log?.info(
      { ...baseFields, background: true },
      'started background worktree setup script',
    );
    void exited.then(async (outcome) => {
      if (outcome.kind === 'exit' && outcome.code !== 0) {
        await waitBrieflyForPipes(pipesClosed);
      }
      reportOutcome(outcome);
    });
    return;
  }

  // Foreground setup runs under `SupervisedChild` so cancellation terminates
  // the entire process tree across Unix process groups and Windows Job Objects.
  log?.info(
    { ...baseFields, background: false },
    'running worktree setup script',
  );
  const outcome = await runSupervisedForeground({
    command: setup.script,
    args: [],
    cwd: worktreePath,
    shell: true,
    env,
    signal,
    log,
    logFields: baseFields,
    abortMessage: 'worktree setup script aborted',
    terminationFailedMessage: `failed to terminate worktree setup process tree in ${worktreePath}`,
    attachOutput,
  });
  const failureMessage = reportOutcome(outcome);
  if (failureMessage !== null) {
    throw new Error(failureMessage);
  }
}

/**
 * Run a non-shell command (such as `git worktree add`, whose `post-checkout`
 * hook may block) under `SupervisedChild` so an `AbortSignal` terminates the
 * entire process tree across Unix and Windows.
 */
export async function runCancellableCommand(input: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly signal: AbortSignal;
  readonly log?: DreamuxLogger | undefined;
}): Promise<void> {
  const { command, args, cwd, env, signal, log } = input;
  let outputTail = '';
  const appendOutput = (chunk: string): void => {
    outputTail += chunk;
    if (outputTail.length > OUTPUT_TAIL_LIMIT) {
      outputTail = outputTail.slice(-OUTPUT_TAIL_LIMIT);
    }
  };
  const attachOutput = (child: ChildProcess): Promise<void> => {
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', appendOutput);
    child.stderr?.on('data', appendOutput);
    return new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      child.once('close', () => resolve());
      child.once('error', () => resolve());
    });
  };
  const outcome = await runSupervisedForeground({
    command,
    args,
    cwd,
    shell: false,
    env,
    signal,
    log,
    logFields: { command, cwd },
    abortMessage: null,
    terminationFailedMessage: `failed to terminate ${command} in ${cwd}`,
    attachOutput,
  });
  if (outcome.kind === 'error') throw outcome.error;
  if (outcome.code !== 0) {
    const detail = outputTail.trim();
    throw new Error(
      `${command} ${args.join(' ')} failed (${outcome.code ?? outcome.signal ?? 'unknown'})` +
        (detail !== '' ? `: ${detail}` : ''),
    );
  }
}

/**
 * Unified foreground process-tree executor for setup scripts and cancellable
 * Git commands. Re-checks abort after pipe flushing so an abort arriving
 * during the 50ms pipe-flush window still awaits `stop()` and surfaces
 * `WorktreeTerminationError` if process-tree termination fails.
 */
async function runSupervisedForeground(input: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly shell: boolean;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly log?: DreamuxLogger | undefined;
  readonly logFields: Record<string, unknown>;
  readonly abortMessage: string | null;
  readonly terminationFailedMessage: string;
  readonly attachOutput: (child: ChildProcess) => Promise<void>;
}): Promise<SetupScriptOutcome> {
  const { command, args, cwd, shell, env, signal, log, logFields } = input;
  if (signal?.aborted) {
    throw setupAbortError(signal.reason, cwd);
  }
  const supervised = new SupervisedChild(
    {
      kind: 'spawn',
      command,
      args,
      options: {
        cwd,
        shell,
        ...(env !== undefined ? { env } : {}),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    },
    { stopTimeoutMs: 200, pollIntervalMs: 10 },
  );
  let finishOutcome!: (outcome: SetupScriptOutcome) => void;
  let outcomeDone = false;
  const finish = (value: SetupScriptOutcome): void => {
    if (outcomeDone) return;
    outcomeDone = true;
    finishOutcome(value);
  };
  const exited = new Promise<SetupScriptOutcome>((resolve) => {
    finishOutcome = resolve;
  });
  supervised.onExit(({ code, signal: exitSignal }) =>
    finish({ kind: 'exit', code, signal: exitSignal }),
  );
  supervised.onError((error) => finish({ kind: 'error', error }));

  let aborted = false;
  let stopPromise: Promise<void> | null = null;
  let onAbort: (() => void) | undefined;
  const triggerAbort = (): void => {
    if (aborted) return;
    aborted = true;
    stopPromise = supervised.stop();
    void stopPromise.catch(() => undefined);
    finish({ kind: 'error', error: setupAbortError(signal?.reason, cwd) });
  };
  if (signal !== undefined) {
    onAbort = triggerAbort;
    if (signal.aborted) {
      triggerAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  let pipesClosed: Promise<void> = Promise.resolve();
  try {
    if (!aborted) {
      try {
        const child = await supervised.start();
        pipesClosed = input.attachOutput(child);
      } catch (error) {
        if (!aborted) {
          finish({
            kind: 'error',
            error:
              error instanceof Error ? error : new Error(errorMessage(error)),
          });
        }
      }
    }
    const outcome = await exited;
    if (!aborted && outcome.kind === 'exit' && outcome.code !== 0) {
      await waitBrieflyForPipes(pipesClosed);
    }
    if (aborted) {
      try {
        await (stopPromise ?? supervised.stop());
      } catch (stopError) {
        log?.error(
          { ...logFields, err: errorInfo(stopError) },
          input.terminationFailedMessage,
        );
        throw new WorktreeTerminationError(
          `${input.terminationFailedMessage}: ${errorMessage(stopError)}`,
          { cause: stopError },
        );
      }
      if (input.abortMessage !== null) log?.warn(logFields, input.abortMessage);
      throw setupAbortError(signal?.reason, cwd);
    }
    return outcome;
  } finally {
    if (signal !== undefined && onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort);
    }
    if (!aborted) {
      try {
        await supervised.detach();
      } catch (detachError) {
        log?.warn(
          { ...logFields, err: errorInfo(detachError) },
          'failed to release process-tree supervision after clean exit',
        );
      }
    }
  }
}

function setupAbortError(reason: unknown, worktreePath: string): Error {
  if (reason instanceof Error) return reason;
  return new Error(`worktree setup script aborted in ${worktreePath}`);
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

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
  configPath: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`invalid ${configPath}: unknown key "${prefix}${key}"`);
    }
  }
}

function readSetupFields(
  obj: Record<string, unknown>,
  prefix: string,
  configPath: string,
): SetupFields {
  const rawScript = obj['script'];
  if (rawScript !== undefined && typeof rawScript !== 'string') {
    throw new Error(
      `invalid ${configPath}: ${prefix}script must be a string (got ${describeType(rawScript)})`,
    );
  }
  const rawBackground = obj['background'];
  if (rawBackground !== undefined && typeof rawBackground !== 'boolean') {
    throw new Error(
      `invalid ${configPath}: ${prefix}background must be a boolean (got ${describeType(rawBackground)})`,
    );
  }
  return {
    script: rawScript,
    background: rawBackground,
  };
}

function isSupportedPlatform(
  platform: NodeJS.Platform,
): platform is WorktreeSetupPlatform {
  return platform === 'darwin' || platform === 'linux' || platform === 'win32';
}

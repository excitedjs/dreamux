import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import type { DreamuxEnvironment } from '@excitedjs/dreamux-types';
import {
  ActivityError,
  assertUnixSocketPathBudget,
  unixSocketPathFitsBudget,
} from '@excitedjs/dreamux-utils';

import type { UnagentConfig } from './config.js';

export const UNAGENT_HOME_DIR_NAME = '.unAgent';

export function unagentSpawnEnv(
  extraEnv: Readonly<Record<string, string>>,
  baseEnv: DreamuxEnvironment = globalThis.process.env,
): Record<string, string | undefined> {
  return {
    ...baseEnv,
    ...extraEnv,
  };
}

function resolveHomeDir(
  env: DreamuxEnvironment,
  homeOverride?: string,
): string {
  if (homeOverride !== undefined && homeOverride !== '') return homeOverride;
  return (
    env['HOME'] ?? env['USERPROFILE'] ?? (homedir() || globalThis.process.cwd())
  );
}

export function expandTildePath(
  input: string,
  env: DreamuxEnvironment = globalThis.process.env,
  homeOverride?: string,
): string {
  const home = resolveHomeDir(env, homeOverride);
  if (input === '~') return home;
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return join(home, input.slice(2));
  }
  return input;
}

export function resolveUnagentPath(
  raw: string,
  baseDir: string,
  env: DreamuxEnvironment = globalThis.process.env,
  homeOverride?: string,
): string {
  const expanded = expandTildePath(raw, env, homeOverride);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded);
}

/**
 * Normalize spawn env so `UNAGENT_HOME` (if set via `extra_env` or ambient env)
 * uses the exact same tilde/relative path resolution as cold activity reads.
 */
export function normalizedUnagentSpawnEnv(
  extraEnv: Readonly<Record<string, string>>,
  baseCwd: string,
  baseEnv: DreamuxEnvironment = globalThis.process.env,
  homeOverride?: string,
): Record<string, string | undefined> {
  const merged = unagentSpawnEnv(extraEnv, baseEnv);
  const rawHome = merged['UNAGENT_HOME'];
  if (rawHome !== undefined && rawHome.trim() !== '') {
    merged['UNAGENT_HOME'] = resolveUnagentPath(
      rawHome.trim(),
      baseCwd,
      merged,
      homeOverride,
    );
  }
  return merged;
}

/**
 * Resolve unAgent's operator state root (`$UNAGENT_HOME` or `~/.unAgent`),
 * matching unAgent's `unagentHome()` in `packages/protocol/src/paths.ts`.
 */
export function resolveUnagentHome(
  env: DreamuxEnvironment = globalThis.process.env,
  homeOverride?: string,
  baseCwd: string = globalThis.process.cwd(),
): string {
  const fromEnv = env['UNAGENT_HOME'];
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    return resolveUnagentPath(fromEnv.trim(), baseCwd, env, homeOverride);
  }
  return join(resolveHomeDir(env, homeOverride), UNAGENT_HOME_DIR_NAME);
}

function readFlagValue(
  extraArgs: readonly string[],
  flag: string,
): string | null {
  let found: string | null = null;
  const prefix = `${flag}=`;
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i]!;
    if (arg === flag && i + 1 < extraArgs.length) {
      found = extraArgs[i + 1]!;
      i += 1;
    } else if (arg.startsWith(prefix)) {
      found = arg.slice(prefix.length);
    }
  }
  return found !== null && found.trim() !== '' ? found.trim() : null;
}

/**
 * Resolve unAgent's session data directory (`config.data_dir` > `--data-dir` in
 * `extra_args` > `$UNAGENT_HOME` > `~/.unAgent`).
 */
export function resolveUnagentDataDir(
  config: UnagentConfig,
  env: DreamuxEnvironment = globalThis.process.env,
  baseCwd: string = globalThis.process.cwd(),
  homeOverride?: string,
): string {
  const cliDataDir = readFlagValue(config.extra_args, '--data-dir');
  if (cliDataDir !== null) {
    return resolveUnagentPath(cliDataDir, baseCwd, env, homeOverride);
  }
  if (config.data_dir !== null) {
    return resolveUnagentPath(config.data_dir, baseCwd, env, homeOverride);
  }
  return resolveUnagentHome(env, homeOverride, baseCwd);
}

export interface UnagentSessionFileLocation {
  readonly root: string;
  readonly path: string;
}

const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Locate `<dataDir>/sessions/<sessionId>/events.jsonl` while rejecting path
 * traversal characters in `sessionId`.
 */
export function resolveUnagentSessionFile(
  dataDir: string,
  sessionId: string,
): UnagentSessionFileLocation {
  if (
    !SAFE_SESSION_ID.test(sessionId) ||
    sessionId === '.' ||
    sessionId === '..'
  ) {
    throw new ActivityError(
      'invalid',
      'unAgent session id is not a valid filename segment',
    );
  }
  const root = resolve(dataDir, 'sessions');
  return {
    root,
    path: join(root, sessionId, 'events.jsonl'),
  };
}

/**
 * Allocate a fresh volatile socket endpoint for one dedicated `unagent-daemon`
 * subprocess inside the first candidate directory fitting the Unix `sun_path`
 * budget (or a Windows named pipe on win32).
 */
export function allocateUnagentSocketPath(
  runtimeSocketDirs: readonly string[],
  runtimeId: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const nonce = randomBytes(4).toString('hex');
  const tag = createHash('sha256')
    .update(`${runtimeId}:${nonce}`)
    .digest('hex')
    .slice(0, 12);
  if (platform === 'win32') {
    return `\\\\.\\pipe\\dreamux-ua-${tag}`;
  }
  const fileName = `ua-${tag}.sock`;
  let lastCandidate = '';
  for (const dir of runtimeSocketDirs) {
    const candidate = join(dir, fileName);
    lastCandidate = candidate;
    if (unixSocketPathFitsBudget(candidate)) {
      return candidate;
    }
  }
  if (lastCandidate === '') {
    throw new Error(
      'Dreamux host supplied no runtimeSocketDirs for unAgent daemon socket',
    );
  }
  return assertUnixSocketPathBudget(
    lastCandidate,
    'unAgent daemon Unix socket path',
  );
}

export function unagentLogPath(logsDir: string, runtimeId: string): string {
  const safeId = runtimeId.replace(/[^A-Za-z0-9._-]+/g, '_');
  return join(logsDir, 'unagent', `${safeId}.log`);
}

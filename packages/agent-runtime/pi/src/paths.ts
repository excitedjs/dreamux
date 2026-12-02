import { open, opendir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import type { DreamuxEnvironment } from '@excitedjs/dreamux-types';
import {
  ActivityError,
  createScanBudget,
  readBytesAt,
} from '@excitedjs/dreamux-utils';

/** Maximum bytes scanned from a candidate file head to find its session header. */
const SESSION_HEADER_PROBE_BYTES = 65_536;

export interface ResolvedPiSessionDir {
  readonly dir: string;
  /** True when `--session-dir`, `PI_CODING_AGENT_SESSION_DIR`, or settings.json `sessionDir` overrides per-cwd grouping. */
  readonly customDir: boolean;
}

export interface LocatedPiSession {
  readonly path: string;
  readonly root: string;
  readonly sessionId: string;
  readonly cwd: string | null;
}

export function piSpawnEnv(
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

function resolveRelativePath(
  raw: string,
  baseDir: string,
  env: DreamuxEnvironment,
  homeOverride?: string,
): string {
  const expanded = expandTildePath(raw, env, homeOverride);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded);
}

/**
 * Resolve Pi's operator state root (`~/.pi/agent` or `PI_CODING_AGENT_DIR`),
 * matching Pi's `getAgentDir()` precedence. Relative env values resolve
 * against `baseCwd` when provided.
 */
export function resolvePiAgentDir(
  env: DreamuxEnvironment = globalThis.process.env,
  homeOverride?: string,
  baseCwd: string = globalThis.process.cwd(),
): string {
  const fromEnv = env['PI_CODING_AGENT_DIR'];
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    return resolveRelativePath(fromEnv.trim(), baseCwd, env, homeOverride);
  }
  return join(resolveHomeDir(env, homeOverride), '.pi', 'agent');
}

/**
 * Pure encoding of an already-resolved path string, matching Pi's
 * `getDefaultSessionDirPath`: `--${resolved.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`.
 */
export function encodePiResolvedCwd(resolvedCwd: string): string {
  return `--${resolvedCwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
}

export function encodePiCwd(cwd: string): string {
  return encodePiResolvedCwd(resolve(cwd));
}

/**
 * Match Pi's CLI flag parsing (`args.js`): two-token `--flag <value>` only.
 */
function readTwoTokenFlagValue(
  extraArgs: readonly string[],
  flag: string,
): string | null {
  let found: string | null = null;
  for (let i = 0; i < extraArgs.length; i += 1) {
    if (extraArgs[i] === flag && i + 1 < extraArgs.length) {
      found = extraArgs[i + 1]!;
      i += 1;
    }
  }
  return found !== null && found.trim() !== '' ? found.trim() : null;
}

async function readSessionDirFromSettingsFile(
  settingsPath: string,
): Promise<string | undefined> {
  let raw: string;
  try {
    raw = await readFile(settingsPath, 'utf8');
  } catch {
    return undefined;
  }
  try {
    // Match Pi 1.7.0 SettingsManager: strip a single leading UTF-8 BOM.
    const normalized = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const parsed = JSON.parse(normalized) as unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      const value = (parsed as Record<string, unknown>)['sessionDir'];
      if (typeof value === 'string') {
        return value.trim();
      }
    }
  } catch {
    // Malformed settings.json is ignored by Pi's startup settings loader.
  }
  return undefined;
}

async function readSettingsSessionDir(
  cwd: string,
  agentDir: string,
): Promise<string | null> {
  // Match Pi 1.7.0 SettingsManager.create(cwd, agentDir): project-local
  // `<cwd>/.pi/settings.json` overrides global `<agentDir>/settings.json`.
  const projectValue = await readSessionDirFromSettingsFile(
    join(resolve(cwd), '.pi', 'settings.json'),
  );
  if (projectValue !== undefined) {
    return projectValue !== '' ? projectValue : null;
  }
  const globalValue = await readSessionDirFromSettingsFile(
    join(agentDir, 'settings.json'),
  );
  return globalValue !== undefined && globalValue !== '' ? globalValue : null;
}

async function canonicalizeCwd(cwd: string): Promise<string> {
  try {
    return await realpath(cwd);
  } catch {
    return resolve(cwd);
  }
}

/**
 * Resolve Pi's session storage directory following Pi 1.7.0 `main.js:606-610`
 * and `SettingsManager.create(cwd, agentDir)`:
 * `--session-dir <dir>` > `PI_CODING_AGENT_SESSION_DIR` >
 * `<cwd>/.pi/settings.json` `sessionDir` >
 * `<agentDir>/settings.json` `sessionDir` >
 * `<agentDir>/sessions/<encoded-cwd>`.
 */
export async function resolvePiSessionsDir(
  cwd: string,
  env: DreamuxEnvironment = globalThis.process.env,
  extraArgs: readonly string[] = [],
  homeOverride?: string,
): Promise<ResolvedPiSessionDir> {
  const physicalCwd = await canonicalizeCwd(cwd);
  const cliSessionDir = readTwoTokenFlagValue(extraArgs, '--session-dir');
  if (cliSessionDir !== null) {
    return {
      dir: resolveRelativePath(cliSessionDir, physicalCwd, env, homeOverride),
      customDir: true,
    };
  }
  const envSessionDir = env['PI_CODING_AGENT_SESSION_DIR'];
  if (envSessionDir !== undefined && envSessionDir.trim() !== '') {
    return {
      dir: resolveRelativePath(
        envSessionDir.trim(),
        physicalCwd,
        env,
        homeOverride,
      ),
      customDir: true,
    };
  }
  const cliAgentDir = readTwoTokenFlagValue(extraArgs, '--agent-dir');
  const agentDir =
    cliAgentDir !== null
      ? resolveRelativePath(cliAgentDir, physicalCwd, env, homeOverride)
      : resolvePiAgentDir(env, homeOverride, physicalCwd);
  const settingsSessionDir = await readSettingsSessionDir(
    physicalCwd,
    agentDir,
  );
  if (settingsSessionDir !== null) {
    return {
      dir: resolveRelativePath(
        settingsSessionDir,
        physicalCwd,
        env,
        homeOverride,
      ),
      customDir: true,
    };
  }
  return {
    dir: join(agentDir, 'sessions', encodePiCwd(physicalCwd)),
    customDir: false,
  };
}

function pathsEqual(a: string, b: string): boolean {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

interface PiSessionHeader {
  readonly id: string;
  readonly cwd: string | null;
}

async function readSessionHeader(
  filePath: string,
): Promise<PiSessionHeader | null> {
  // Check file type before open() so a FIFO/socket named `*.jsonl` cannot
  // block open(O_RDONLY) indefinitely ahead of the discovery scan budget.
  const preInfo = await stat(filePath).catch(() => null);
  if (preInfo === null || !preInfo.isFile()) return null;
  const handle = await open(filePath, 'r').catch(() => null);
  if (handle === null) return null;
  try {
    const info = await handle.stat().catch(() => null);
    if (info === null || !info.isFile()) return null;
    const bytes = await readBytesAt(
      handle,
      0,
      Math.min(info.size, SESSION_HEADER_PROBE_BYTES),
    ).catch(() => null);
    if (bytes === null) return null;
    const text = bytes.toString('utf8');
    const lines = text.split('\n');
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (trimmed === '') continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (typeof parsed !== 'object' || parsed === null) return null;
      const rec = parsed as Record<string, unknown>;
      if (rec['type'] !== 'session' || typeof rec['id'] !== 'string') {
        return null;
      }
      return {
        id: rec['id'],
        cwd: typeof rec['cwd'] === 'string' ? rec['cwd'] : null,
      };
    }
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function matchCandidateSessionFile(input: {
  candidatePath: string;
  canonicalRoot: string;
  sessionId: string;
  cwd: string;
  customDir: boolean;
}): Promise<LocatedPiSession | null> {
  const header = await readSessionHeader(input.candidatePath);
  if (header === null || header.id !== input.sessionId) return null;
  if (input.customDir && header.cwd !== null && header.cwd !== '') {
    const headerCwd = await canonicalizeCwd(header.cwd);
    const targetCwd = await canonicalizeCwd(input.cwd);
    if (!pathsEqual(headerCwd, targetCwd)) {
      return null;
    }
  }
  let canonicalPath: string;
  try {
    canonicalPath = await realpath(input.candidatePath);
  } catch {
    return null;
  }
  return {
    path: canonicalPath,
    root: input.canonicalRoot,
    sessionId: header.id,
    cwd: header.cwd,
  };
}

/**
 * Locate the exact persisted JSONL file for `sessionId` under the resolved Pi
 * session directory. Shared by exact resume (`start()`) and cold activity
 * reads (`readRecentActivity()`). Bounded by `createScanBudget` so missing-id
 * lookups cannot scan unbounded directories; exact `_<sessionId>.jsonl`
 * candidates are validated immediately during directory streaming.
 */
export async function findPiSessionFile(input: {
  sessionId: string;
  cwd: string;
  env?: DreamuxEnvironment;
  extraArgs?: readonly string[];
  homeOverride?: string;
}): Promise<LocatedPiSession | null> {
  const env = input.env ?? globalThis.process.env;
  const resolved = await resolvePiSessionsDir(
    input.cwd,
    env,
    input.extraArgs ?? [],
    input.homeOverride,
  );
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(resolved.dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new ActivityError(
      'unreadable',
      'Pi session directory is unreadable',
      {
        cause: error,
      },
    );
  }
  const budget = createScanBudget({
    limitError: () =>
      new ActivityError(
        'scan_unsupported',
        'Pi session discovery exceeded scan budget',
      ),
  });
  let dir;
  try {
    dir = await opendir(canonicalRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new ActivityError(
      'unreadable',
      'Pi session directory is unreadable',
      {
        cause: error,
      },
    );
  }
  const suffix = `_${input.sessionId}.jsonl`;
  const otherMatches: string[] = [];
  try {
    for await (const entry of dir) {
      budget.inspect(1);
      const name = entry.name;
      if (!name.endsWith('.jsonl')) continue;
      if (name.endsWith(suffix)) {
        const matched = await matchCandidateSessionFile({
          candidatePath: join(canonicalRoot, name),
          canonicalRoot,
          sessionId: input.sessionId,
          cwd: input.cwd,
          customDir: resolved.customDir,
        });
        if (matched !== null) return matched;
      } else {
        otherMatches.push(name);
      }
    }
  } catch (error) {
    if (error instanceof ActivityError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new ActivityError(
      'unreadable',
      'Pi session directory is unreadable',
      {
        cause: error,
      },
    );
  }
  otherMatches.sort((a, b) => b.localeCompare(a));
  for (const name of otherMatches) {
    budget.inspect(0);
    const matched = await matchCandidateSessionFile({
      candidatePath: join(canonicalRoot, name),
      canonicalRoot,
      sessionId: input.sessionId,
      cwd: input.cwd,
      customDir: resolved.customDir,
    });
    if (matched !== null) return matched;
  }
  return null;
}

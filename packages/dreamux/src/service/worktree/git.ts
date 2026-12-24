import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';

import { execa } from 'execa';

import { isNotFound } from '../../platform/fs-errors.js';

/** Fixed C-locale environment so Git diagnostics remain locale-independent. */
export const C_LOCALE_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  LC_ALL: 'C',
  LANG: 'C',
};

/** Prefix for Git `--lock --reason` tokens held while a checkout is preparing. */
export const PREPARING_LOCK_PREFIX = 'dreamux-preparing:';

export interface ListedWorktree {
  readonly path: string;
  readonly branch: string | null;
  readonly bare: boolean;
  readonly lockedReason: string | null;
}

interface PorcelainWorktreeStanza {
  readonly rawPath: string;
  readonly branch: string | null;
  readonly bare: boolean;
  readonly lockedReason: string | null;
}

export async function git(
  cwd: string,
  args: string[],
): Promise<{ stdout: string }> {
  return execa('git', args, { cwd, env: C_LOCALE_ENV });
}

export async function gitOk(cwd: string, args: string[]): Promise<boolean> {
  try {
    await git(cwd, args);
    return true;
  } catch {
    return false;
  }
}

export function isNotGitRepositoryError(error: unknown): boolean {
  const text =
    error instanceof Error
      ? `${error.message}\n${String((error as { stderr?: unknown }).stderr ?? '')}`
      : String(error);
  return /not a git repository/i.test(text);
}

export async function readCommonGitDir(repo: string): Promise<string> {
  return (
    await git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  ).stdout.trim();
}

/**
 * Parse only the first (main repository) stanza of `git worktree list --porcelain`
 * so unrelated linked worktrees with inaccessible parent directories never fail
 * or slow down repository root resolution.
 */
export async function readMainWorktreeEntry(
  repo: string,
): Promise<{ path: string; bare: boolean } | undefined> {
  const result = await git(repo, ['worktree', 'list', '--porcelain']);
  const first = parsePorcelainWorktreeStanzas(result.stdout, 1)[0];
  if (first === undefined) return undefined;
  return {
    path: await canonicalizeListedPath(first.rawPath),
    bare: first.bare,
  };
}

export async function listWorktrees(repo: string): Promise<ListedWorktree[]> {
  const result = await git(repo, ['worktree', 'list', '--porcelain']);
  const stanzas = parsePorcelainWorktreeStanzas(result.stdout);
  return Promise.all(
    stanzas.map(async (stanza) => ({
      path: await canonicalizeListedPath(stanza.rawPath),
      branch: stanza.branch,
      bare: stanza.bare,
      lockedReason: stanza.lockedReason,
    })),
  );
}

/**
 * Prove what a forced removal is about to delete: match against the
 * repository's worktree registry and refuse to remove the source repository.
 */
export async function assertRemovableWorktree(input: {
  repo: string;
  path: string;
}): Promise<void> {
  const target = await realpath(input.path);
  if (target === (await realpath(input.repo))) {
    throw new Error(
      'refusing to remove the source repository as a managed worktree: ' +
        input.path,
    );
  }
  const entries = await listWorktrees(input.repo);
  if (!entries.some((entry) => entry.path === target)) {
    throw new Error(
      'refusing to force-remove a path that is not a registered worktree of ' +
        `${input.repo}: ${input.path}`,
    );
  }
}

export async function assertRegisteredWorktree(input: {
  repo: string;
  path: string;
  branch: string;
}): Promise<void> {
  const entries = await listWorktrees(input.repo);
  const expectedPath = await realpath(input.path);
  const matched = entries.find((entry) => entry.path === expectedPath);
  if (matched === undefined) {
    throw new Error(
      `managed worktree path already exists but is not registered for source repo: ${input.path}`,
    );
  }
  const expectedBranch = `refs/heads/${input.branch}`;
  if (matched.branch !== expectedBranch) {
    throw new Error(
      `managed worktree path already exists with unexpected branch: ` +
        `${input.path} has ${matched.branch ?? 'detached HEAD'}, expected ${expectedBranch}`,
    );
  }
  if (matched.lockedReason?.startsWith(PREPARING_LOCK_PREFIX)) {
    throw new Error(
      `managed worktree checkout has an unfinished preparation lock and cannot be reused: ${input.path}`,
    );
  }
}

function parsePorcelainWorktreeStanzas(
  stdout: string,
  limit?: number,
): PorcelainWorktreeStanza[] {
  const stanzas: PorcelainWorktreeStanza[] = [];
  let rawPath: string | null = null;
  let branch: string | null = null;
  let bare = false;
  let lockedReason: string | null = null;
  const flush = (): void => {
    if (rawPath === null) return;
    stanzas.push({ rawPath, branch, bare, lockedReason });
    rawPath = null;
    branch = null;
    bare = false;
    lockedReason = null;
  };
  for (const line of stdout.split('\n')) {
    if (line === '') {
      flush();
      if (limit !== undefined && stanzas.length >= limit) break;
      continue;
    }
    if (line.startsWith('worktree ')) {
      flush();
      if (limit !== undefined && stanzas.length >= limit) break;
      rawPath = line.slice('worktree '.length);
    } else if (line.startsWith('branch ') && rawPath !== null) {
      branch = line.slice('branch '.length);
    } else if (line === 'bare' && rawPath !== null) {
      bare = true;
    } else if (line === 'locked' && rawPath !== null) {
      lockedReason = '';
    } else if (line.startsWith('locked ') && rawPath !== null) {
      lockedReason = line.slice('locked '.length);
    }
  }
  if (limit === undefined || stanzas.length < limit) flush();
  return stanzas;
}

async function canonicalizeListedPath(listedPath: string): Promise<string> {
  return realpath(listedPath).catch((err: unknown) => {
    if (isNotFound(err)) return resolve(listedPath);
    throw err;
  });
}

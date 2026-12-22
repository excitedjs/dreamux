import { randomUUID } from 'node:crypto';
import {
  access,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import type { DreamuxLogger } from '@excitedjs/dreamux-types';
import { errorInfo } from '@excitedjs/dreamux-utils';

import { isNotFound } from '../../platform/fs-errors.js';
import { git, PREPARING_LOCK_PREFIX } from './git.js';

/**
 * Ownership handle for a newly created managed checkout held under Git's native
 * `--lock --reason "dreamux-preparing:<uuid>"` lock until setup and sibling
 * occupancy checks succeed.
 *
 * Callers MUST call `commit()` BEFORE persisting durable identity so a lost or
 * replaced lock (or unlock failure) fails cleanly without ever writing an
 * identity that points to a foreign or still-locked checkout. If durable
 * identity persistence then fails after `commit()`, `rollback()` still verifies
 * the exact committed admin directory before single-`--force` removal.
 */
export interface PreparedWorktreeClaim {
  /** Verify ownership and release the preparation lock before persisting identity. */
  commit(): Promise<void>;
  /** Surgically roll back only this attempt's checkout. */
  rollback(): Promise<void>;
}

/** Mint the unique `--lock --reason` token bound to one `git worktree add`. */
export function createPreparingLockReason(): string {
  return `${PREPARING_LOCK_PREFIX}${randomUUID()}`;
}

/**
 * Create a stateful claim handle bound to one `git worktree add --lock --reason`
 * attempt, tracking whether `commit()` already unlocked `adminDir`.
 */
export function createPreparedWorktreeClaim(input: {
  commonDir: string;
  sourceRepo: string;
  path: string;
  lockReason: string;
  removeRegistered: (expectedAdminDir: string) => Promise<void>;
  log?: DreamuxLogger | undefined;
  message: string;
}): PreparedWorktreeClaim {
  let committedAdminDir: string | null = null;
  return {
    async commit(): Promise<void> {
      committedAdminDir = await commitPreparedWorktreeLock({
        commonDir: input.commonDir,
        path: input.path,
        lockReason: input.lockReason,
      });
    },
    async rollback(): Promise<void> {
      if (committedAdminDir !== null) {
        await rollbackCommittedWorktree({
          sourceRepo: input.sourceRepo,
          path: input.path,
          adminDir: committedAdminDir,
          removeRegistered: input.removeRegistered,
          log: input.log,
          message: input.message,
        });
        return;
      }
      await rollbackPreparedWorktreeLock({
        commonDir: input.commonDir,
        sourceRepo: input.sourceRepo,
        path: input.path,
        lockReason: input.lockReason,
        removeRegistered: input.removeRegistered,
        log: input.log,
        message: input.message,
      });
    },
  };
}

/**
 * Unlock a checkout whose admin directory still holds this exact preparation
 * lock token and return its canonical admin directory. Throws loudly if the
 * lock was lost/replaced or unlock fails.
 */
async function commitPreparedWorktreeLock(input: {
  commonDir: string;
  path: string;
  lockReason: string;
}): Promise<string> {
  const adminDir = await resolveCheckoutAdminDir(input.path);
  if (adminDir === null) {
    throw new Error(
      `managed worktree checkout is missing its Git admin link before commit: ${input.path}`,
    );
  }
  const locked = await readFileTextIfPresent(join(adminDir, 'locked'));
  if (locked?.trim() !== input.lockReason) {
    throw new Error(
      `managed worktree preparation lock was lost or replaced before commit: ${input.path}`,
    );
  }
  await git(input.commonDir, ['worktree', 'unlock', input.path]);
  return adminDir;
}

/**
 * Surgically roll back only the worktree admin entry and checkout proven to
 * belong to this `git worktree add --lock --reason <lockReason>` attempt:
 * - Never touches a foreign checkout (different or absent lock token);
 * - Never deletes a moved worktree (`gitdir` no longer points to `<path>/.git`);
 * - Never deletes an unrelated directory that replaced `<path>`;
 * - Unlocks ONLY this verified `adminDir`'s lock file and uses single-`--force`
 *   `git worktree remove --force` (never `--force --force`), re-checking that
 *   `<path>/.git` still resolves to `adminDir` right before invoking Git so a
 *   concurrently replaced or locked foreign checkout is never removed.
 */
export async function rollbackPreparedWorktreeLock(input: {
  commonDir: string;
  sourceRepo: string;
  path: string;
  lockReason: string;
  removeRegistered: (expectedAdminDir: string) => Promise<void>;
  log?: DreamuxLogger | undefined;
  message: string;
}): Promise<void> {
  const { commonDir, sourceRepo, path, lockReason } = input;
  try {
    const adminDir = await findAdminDirByLockReason(commonDir, lockReason);
    if (adminDir === null) return;

    const pointedGitDir = await readAdminGitDirPointer(adminDir);
    if (
      pointedGitDir === null ||
      !(await pointsToTargetPath(pointedGitDir, path))
    ) {
      input.log?.warn(
        {
          source_repo: sourceRepo,
          worktree_path: path,
          admin_dir: adminDir,
        },
        'worktree admin entry now points to a different path (likely moved); skipping rollback',
      );
      return;
    }

    if (await pathExists(path)) {
      const linkedAdmin = await resolveCheckoutAdminDir(path);
      if (linkedAdmin === adminDir) {
        // Remove ONLY this verified admin dir's own lock file (never a foreign
        // checkout's lock), then remove with single `--force` after re-checking
        // `<path>/.git === adminDir` immediately before invoking Git.
        const lockFile = join(adminDir, 'locked');
        await rm(lockFile, { force: true });
        try {
          await input.removeRegistered(adminDir);
        } catch (removeErr) {
          // Best-effort restore of our preparing lock if `adminDir` still
          // exists (note: Git may already have removed `adminDir` even when
          // checkout directory deletion failed).
          if (await pathExists(adminDir)) {
            await writeFile(lockFile, `${lockReason}\n`, {
              encoding: 'utf8',
              flag: 'wx',
            }).catch(() => undefined);
          }
          throw removeErr;
        }
        return;
      }
      input.log?.warn(
        {
          source_repo: sourceRepo,
          worktree_path: path,
          admin_dir: adminDir,
        },
        'worktree path is no longer linked to this creation; removing orphaned admin entry only',
      );
    }

    await rm(adminDir, { recursive: true, force: true });
  } catch (rollbackError) {
    input.log?.warn(
      {
        source_repo: sourceRepo,
        worktree_path: path,
        err: errorInfo(rollbackError),
      },
      input.message,
    );
  }
}

/**
 * Roll back a checkout whose preparation lock was already released by
 * `commit()` right before durable identity persistence failed. Verifies that
 * `<path>/.git` still resolves to the exact committed `adminDir` and uses
 * single-`--force` removal (never bypassing any lock).
 */
async function rollbackCommittedWorktree(input: {
  sourceRepo: string;
  path: string;
  adminDir: string;
  removeRegistered: (expectedAdminDir: string) => Promise<void>;
  log?: DreamuxLogger | undefined;
  message: string;
}): Promise<void> {
  const { sourceRepo, path, adminDir } = input;
  try {
    if (!(await pathExists(path))) return;
    const linkedAdmin = await resolveCheckoutAdminDir(path);
    if (linkedAdmin !== adminDir) return;
    await input.removeRegistered(adminDir);
  } catch (rollbackError) {
    input.log?.warn(
      {
        source_repo: sourceRepo,
        worktree_path: path,
        err: errorInfo(rollbackError),
      },
      input.message,
    );
  }
}

/**
 * Read `<checkoutPath>/.git` (`gitdir: ...`) and return the canonical worktree
 * admin directory it points to, or `null` when absent or not a linked worktree.
 */
export async function resolveCheckoutAdminDir(
  checkoutPath: string,
): Promise<string | null> {
  const text = await readFileTextIfPresent(join(checkoutPath, '.git'));
  if (text === null) return null;
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (!firstLine.startsWith('gitdir:')) return null;
  const target = firstLine.slice('gitdir:'.length).trim();
  if (target === '') return null;
  const resolved = resolve(checkoutPath, target);
  return realpath(resolved).catch(() => resolved);
}

async function findAdminDirByLockReason(
  commonDir: string,
  lockReason: string,
): Promise<string | null> {
  const worktreesDir = join(commonDir, 'worktrees');
  let entries: string[];
  try {
    entries = await readdir(worktreesDir);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
  for (const name of entries) {
    const adminDir = join(worktreesDir, name);
    const locked = await readFileTextIfPresent(join(adminDir, 'locked'));
    if (locked?.trim() === lockReason) {
      return await realpath(adminDir).catch(() => resolve(adminDir));
    }
  }
  return null;
}

async function readAdminGitDirPointer(
  adminDir: string,
): Promise<string | null> {
  const pointer = await readFileTextIfPresent(join(adminDir, 'gitdir'));
  if (pointer === null) return null;
  const trimmed = pointer.trim();
  return trimmed === '' ? null : resolve(adminDir, trimmed);
}

async function pointsToTargetPath(
  pointedGitDir: string,
  targetPath: string,
): Promise<boolean> {
  const resolvedTargetGit = resolve(targetPath, '.git');
  if (pointedGitDir === resolvedTargetGit) return true;
  const canonicalTargetGit = join(
    await realpath(targetPath).catch(() => resolve(targetPath)),
    '.git',
  );
  if (pointedGitDir === canonicalTargetGit) return true;
  const canonicalPointedGit = join(
    await realpath(dirname(pointedGitDir)).catch(() => dirname(pointedGitDir)),
    '.git',
  );
  return canonicalPointedGit === canonicalTargetGit;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
}

async function readFileTextIfPresent(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if (isNotFound(error)) return null;
    if ((error as NodeJS.ErrnoException)?.code === 'EISDIR') return null;
    throw error;
  }
}

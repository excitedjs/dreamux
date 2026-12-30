import {
  lstat,
  mkdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';

import type { DreamuxLogger } from '@excitedjs/dreamux-types';
import { errorInfo } from '@excitedjs/dreamux-utils';
import { execa } from 'execa';

import { ValidationError } from '../../platform/errors.js';
import { isNotFound } from '../../platform/fs-errors.js';
import {
  canonicalPath,
  isRealPathUnderDreamuxRoot,
  teamMateNameSegment,
} from '../../platform/paths.js';
import {
  defaultWorkspaceWorkPath,
  directWorkspaceWorkPath,
  managedWorkspaceDir,
  managedWorkspaceGitignorePath,
  managedWorktreePath,
} from './paths.js';
import {
  describeCommandExit,
  runForeground,
  WorktreeTerminationUnproven,
} from './foreground.js';
import { readWorktreeSetup, runWorktreeSetup } from './setup.js';
import type {
  AgentEntityWorktreeCleanupState,
  AgentEntityWorktreeIdentity,
} from '../agent/identity.js';
import type { TeamMateSharedWorkspace } from '../agent/types.js';
import type { TeamMateWorktreeRequest } from './types.js';

export interface WorktreeManagerOptions {
  log?: DreamuxLogger;
}

export type WorktreeCleanupBlockedReason = 'dirty' | 'unmerged';

/** One Team member whose managed checkout refuses a non-forced dissolve. */
export interface BlockedMemberWorktree {
  readonly name: string;
  readonly reason: WorktreeCleanupBlockedReason;
}

export type WorktreeCleanupAssessment =
  | {
      status: 'terminal';
      worktree: AgentEntityWorktreeIdentity;
    }
  | {
      status: 'eligible';
    }
  | {
      status: 'blocked';
      reason: WorktreeCleanupBlockedReason;
      worktree: AgentEntityWorktreeIdentity;
    };

export interface WorktreeCleanupOptions {
  /**
   * Discard uncommitted, untracked, and unmerged work in this worktree so the
   * checkout can be removed. It authorizes losing that and nothing else: the
   * managed branch and every commit on it survive, and a worktree that is not
   * this Team's own managed checkout is never reached at all.
   */
  force?: boolean;
}

/**
 * The neutral "this Agent just runs in a directory" workspace fact.
 *
 * It owns nothing: there is no managed checkout behind it, so no close, cleanup,
 * or recovery path has anything to reclaim. Every borrower of somebody else's
 * directory — a Team member running in its Team's checkout, a default work dir —
 * records exactly this.
 */
export function reuseCwdWorktree(
  path: string,
  cleanup: AgentEntityWorktreeIdentity['cleanup'] = 'keep',
): AgentEntityWorktreeIdentity {
  return {
    mode: 'reuse-cwd',
    slug: null,
    path,
    branch: null,
    base_ref: null,
    cleanup,
    cleanup_state: 'not-managed',
    cleanup_error: null,
  };
}

export class WorktreeManager {
  private readonly log: DreamuxLogger | undefined;

  constructor(options: WorktreeManagerOptions = {}) {
    this.log = options.log;
  }

  async prepare(input: {
    dispatcherId: string;
    teammateName: string;
    cwd: string;
    /**
     * The validated dispatcher workspace (issue #182 PR-4): managed worktrees
     * are placed under `<dispatcherWorkspace>/.workspace/worktree/...`. Required
     * for managed mode; reuse-cwd ignores it (and callers omit it there, so a
     * reuse-cwd spawn never forces the dispatcher cwd contract).
     */
    dispatcherWorkspace?: string;
    /** Resolve a new branch's base in the borrowing Team's own checkout. */
    baseRefCwd?: string;
    request?: TeamMateWorktreeRequest | undefined;
  }): Promise<TeamMateSharedWorkspace> {
    const sourceCwd = resolve(input.cwd);
    const mode = input.request?.mode ?? 'reuse-cwd';
    if (mode === 'reuse-cwd') {
      await assertDirectory(sourceCwd);
      return {
        sourceCwd,
        sourceRepo:
          (await this.tryResolveGitRepo(sourceCwd))?.sourceRepo ?? null,
        runtimeCwd: sourceCwd,
        worktree: reuseCwdWorktree(sourceCwd, input.request?.cleanup ?? 'keep'),
      };
    }

    if (input.dispatcherWorkspace === undefined) {
      throw new Error(
        'managed worktree creation requires a dispatcher workspace; the ' +
          'dispatcher must declare an explicit `cwd` (issue #182 PR-4)',
      );
    }
    // Canonicalize the workspace with realpath BEFORE the Dreamux-home guard and
    // before building the worktree path (issue #182 PR-4, PR #186 review P1): a
    // workspace that is outside `~/.dreamux` lexically but symlinks into it would
    // otherwise place managed worktrees physically under Dreamux home. The
    // workspace exists here — `ensureDispatcherWorkspace` mkdir'd it — so the
    // real path is well-defined.
    const dispatcherWorkspace = await realpath(input.dispatcherWorkspace);
    // A managed worktree must never land inside Dreamux's own home tree —
    // including the retired state-dir fallback and any symlink into it. The cwd
    // contract makes a missing workspace fail at startup; this guard additionally
    // rejects a workspace that (really) resolves under `~/.dreamux`.
    if (await isRealPathUnderDreamuxRoot(dispatcherWorkspace)) {
      throw new Error(
        'managed worktrees must not be created under the Dreamux home ' +
          `(~/.dreamux); dispatcher workspace resolves there: ${dispatcherWorkspace}`,
      );
    }
    const resolvedRepo =
      input.baseRefCwd === undefined
        ? await this.resolveGitRepo(sourceCwd)
        : await this.tryResolveGitRepo(sourceCwd);
    if (resolvedRepo === null) {
      throw new ValidationError(
        `a managed repo needs a Git repository at ${sourceCwd}; pass repo.path`,
      );
    }
    const { sourceRepo, isLinkedWorktree } = resolvedRepo;
    const canonicalRepoRoot = await realpath(sourceRepo);
    const slug = validateWorktreeSlug(input.teammateName);
    const branch =
      input.request?.branch ?? `dreamux/${teamMateNameSegment(slug)}`;
    let baseRef = input.request?.base_ref ?? 'HEAD';
    const baseRefCwd =
      input.baseRefCwd ?? (isLinkedWorktree ? sourceCwd : undefined);
    if (baseRefCwd !== undefined && !(await hasBranch(sourceRepo, branch))) {
      const result = await git(baseRefCwd, [
        'rev-parse',
        '--verify',
        '--end-of-options',
        `${baseRef}^{commit}`,
      ]);
      baseRef = result.stdout.trim();
    }
    const path = managedWorktreePath({
      dispatcherWorkspace,
      canonicalRepoRoot,
      slug,
    });
    await this.ensureWorkspaceBoundary(dispatcherWorkspace);
    return {
      sourceCwd,
      sourceRepo,
      runtimeCwd: path,
      worktree: {
        mode: 'managed',
        slug,
        path,
        branch,
        base_ref: baseRef,
        cleanup: input.request?.cleanup ?? 'delete-on-close',
        // No checkout yet: the record is written first, and `materialize`
        // creates the checkout that record then owns.
        cleanup_state: 'deleted',
        cleanup_error: null,
      },
    };
  }

  /**
   * Prepare the default (no-`repo`) workspace for a concrete TeamMate/Team name
   * (issue #199): either a plain `<dispatcherWorkspace>/.workspace/work/<slug>/`
   * directory when workspace isolation is enabled, or the dispatcher workspace
   * itself when disabled. Neither mode creates a git worktree. The dispatcher
   * cwd need not be a git repo — no git command runs — so `source_repo` is
   * reported as null even if the directory happens to sit inside a repo. The
   * `.workspace/` boundary is only created for the isolated mode.
   */
  async prepareDefaultWorkspace(input: {
    dispatcherWorkspace: string;
    slug: string;
    workspaceEnabled: boolean;
  }): Promise<TeamMateSharedWorkspace> {
    const dispatcherWorkspace = await realpath(input.dispatcherWorkspace);
    if (await isRealPathUnderDreamuxRoot(dispatcherWorkspace)) {
      throw new Error(
        'default TeamMate/Team work directories must not be created under the ' +
          `Dreamux home (~/.dreamux); dispatcher workspace resolves there: ${dispatcherWorkspace}`,
      );
    }
    if (input.workspaceEnabled) {
      await this.ensureWorkspaceBoundary(dispatcherWorkspace);
    }
    const path = input.workspaceEnabled
      ? defaultWorkspaceWorkPath({ dispatcherWorkspace, slug: input.slug })
      : directWorkspaceWorkPath({ dispatcherWorkspace, slug: input.slug });
    await mkdir(path, { recursive: true });
    return {
      sourceCwd: path,
      sourceRepo: null,
      runtimeCwd: path,
      worktree: reuseCwdWorktree(path),
    };
  }

  /**
   * The owner records an empty path before Git can populate it. Until the
   * activation write succeeds all failures, including a failed post-checkout
   * hook, leave exactly the same reclaim as a crash during creation.
   */
  async materialize(
    owner: {
      source_repo: string | null;
      worktree: AgentEntityWorktreeIdentity;
    },
    signal: AbortSignal,
    persist: (worktree: AgentEntityWorktreeIdentity) => Promise<unknown>,
  ): Promise<void> {
    const { worktree, source_repo: sourceRepo } = owner;
    const { branch, base_ref: baseRef, path } = worktree;
    if (
      worktree.mode !== 'managed' ||
      sourceRepo === null ||
      branch === null ||
      baseRef === null
    ) {
      throw new Error(`not a managed worktree record: ${path}`);
    }
    const setup = await readWorktreeSetup(sourceRepo);
    if (
      (await pathExists(path)) ||
      (await isRegisteredWorktree(sourceRepo, path))
    ) {
      throw new Error(
        `managed worktree path already exists or is registered and is not this record's checkout: ${path}`,
      );
    }
    signal.throwIfAborted();
    const preparing = {
      ...worktree,
      cleanup_state: 'preparing' as const,
      cleanup_error: null,
    };
    await persist(preparing);
    try {
      const exists = await hasBranch(sourceRepo, branch);
      await gitTree(
        sourceRepo,
        [
          'worktree',
          'add',
          ...(exists ? [] : ['-b', branch]),
          path,
          exists ? branch : baseRef,
        ],
        signal,
      );
      if (setup !== null) {
        await runWorktreeSetup({
          setup,
          sourceRepo,
          worktreePath: path,
          signal,
          log: this.log,
        });
      }
      signal.throwIfAborted();
      await persist({ ...preparing, cleanup_state: 'managed-active' });
      signal.throwIfAborted();
    } catch (error) {
      if (error instanceof WorktreeTerminationUnproven) throw error;
      try {
        const deleted = await this.cleanup({
          source_cwd: sourceRepo,
          source_repo: sourceRepo,
          worktree: preparing,
        });
        await persist(deleted);
      } catch (rollbackError) {
        this.log?.warn(
          { worktree_path: path, err: errorInfo(rollbackError) },
          'failed to roll back unfinished worktree creation',
        );
      }
      throw error;
    }
  }

  async cleanup(
    identity: {
      source_cwd: string;
      source_repo: string | null;
      worktree: AgentEntityWorktreeIdentity;
    },
    options: WorktreeCleanupOptions = {},
  ): Promise<AgentEntityWorktreeIdentity> {
    const worktree = identity.worktree;
    // No runtime ever used a preparing checkout. Even a keep request must
    // discard that failed attempt, but only Git can identify what it created.
    // On failure propagate the error so the caller retains preparing.
    if (worktree.mode === 'managed' && worktree.cleanup_state === 'preparing') {
      const repo =
        identity.source_repo ?? (await this.repoRoot(identity.source_cwd));
      if (await isRegisteredWorktree(repo, worktree.path)) {
        // The path was free before preparing. A killed add may still be
        // locked and detached before Git sets HEAD. Double force clears it.
        await git(await commonGitDir(repo), [
          'worktree',
          'remove',
          '--force',
          '--force',
          worktree.path,
        ]);
      }
      return { ...worktree, cleanup_state: 'deleted', cleanup_error: null };
    }
    const force = options.force === true;
    try {
      const target = await this.resolveCleanupTarget(identity);
      if (target.status === 'terminal') return target.worktree;
      if (!force) {
        const blocked = await retainedState(worktree);
        if (blocked !== null) {
          return { ...worktree, cleanup_state: blocked, cleanup_error: null };
        }
      }
      await this.removeRegisteredWorktree(target.repo, worktree.path, force);
      return { ...worktree, cleanup_state: 'deleted', cleanup_error: null };
    } catch (err) {
      // Git's non-forced removal is the final authority. Re-read the cheap
      // dirty/unmerged facts before classifying its refusal as operational. A
      // terminal/blocked result is durable truth, not an infinite retry.
      try {
        const latest = await this.assessCleanup(identity);
        if (latest.status !== 'eligible') return latest.worktree;
      } catch {
        // Preserve the mutation failure below; a later lifecycle retry will
        // repeat the complete assessment.
      }
      return {
        ...worktree,
        cleanup_state: 'retained-error',
        cleanup_error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Assess automatic cleanup without mutating Git, the filesystem, or Dreamux
   * state. Team dissolve runs this precheck before accepting the request.
   */
  async assessCleanup(identity: {
    source_cwd: string;
    source_repo: string | null;
    worktree: AgentEntityWorktreeIdentity;
  }): Promise<WorktreeCleanupAssessment> {
    if (
      identity.worktree.mode === 'managed' &&
      identity.worktree.cleanup_state === 'preparing'
    ) {
      return { status: 'eligible' };
    }
    const target = await this.resolveCleanupTarget(identity);
    if (target.status === 'terminal') return target;
    const blocked = await retainedState(identity.worktree);
    if (blocked === null) return { status: 'eligible' };
    return {
      status: 'blocked',
      reason: blockedReason(blocked),
      worktree: {
        ...identity.worktree,
        cleanup_state: blocked,
        cleanup_error: null,
      },
    };
  }

  private async resolveCleanupTarget(identity: {
    source_cwd: string;
    source_repo: string | null;
    worktree: AgentEntityWorktreeIdentity;
  }): Promise<
    | { status: 'terminal'; worktree: AgentEntityWorktreeIdentity }
    | { status: 'active'; repo: string }
  > {
    const worktree = identity.worktree;
    if (worktree.mode !== 'managed' || worktree.cleanup_state === 'deleted') {
      return { status: 'terminal', worktree };
    }
    if (worktree.cleanup !== 'delete-on-close') {
      return {
        status: 'terminal',
        worktree: { ...worktree, cleanup_state: 'kept', cleanup_error: null },
      };
    }
    const repo =
      identity.source_repo ?? (await this.repoRoot(identity.source_cwd));
    if (
      !(await pathExists(worktree.path)) &&
      !(await isRegisteredWorktree(repo, worktree.path))
    ) {
      return {
        status: 'terminal',
        worktree: {
          ...worktree,
          cleanup_state: 'deleted',
          cleanup_error: null,
        },
      };
    }
    return { status: 'active', repo };
  }

  /**
   * Ensure `<workspace>/.workspace/` exists and self-ignores its whole subtree,
   * so Dreamux-managed worktrees never surface as content of the dispatcher's
   * own repo (issue #182 PR-4). The boundary is Dreamux-owned, so an existing
   * `.gitignore` that does NOT safely ignore everything is repaired to the
   * canonical content rather than trusted (PR #186 review P2): a stale or
   * tampered boundary file would otherwise let worktree contents leak into the
   * dispatcher repo view.
   */
  private async ensureWorkspaceBoundary(
    dispatcherWorkspace: string,
  ): Promise<void> {
    await mkdir(managedWorkspaceDir(dispatcherWorkspace), { recursive: true });
    const gitignore = managedWorkspaceGitignorePath(dispatcherWorkspace);
    if (await boundaryGitignoreIsSafe(gitignore)) return;
    await writeFile(gitignore, BOUNDARY_GITIGNORE_CONTENT, 'utf8');
  }

  /**
   * Remove one registered worktree from the shared Git directory so removal
   * never holds the checkout open as the subprocess cwd (Windows refuses to
   * remove a directory in use).
   */
  private async removeRegisteredWorktree(
    repo: string,
    path: string,
    force: boolean,
  ): Promise<void> {
    if (force) await assertRemovableWorktree({ repo, path });
    await git(await commonGitDir(repo), [
      'worktree',
      'remove',
      ...(force ? ['--force'] : []),
      path,
    ]);
  }

  private async repoRoot(cwd: string): Promise<string> {
    return (await this.resolveGitRepo(cwd)).sourceRepo;
  }

  /**
   * Resolve the stable main repository root (never a deletable linked worktree)
   * and report whether `cwd` itself sits inside a linked worktree.
   *
   * Supports both standard working-tree repositories and bare repositories.
   */
  private async resolveGitRepo(
    cwd: string,
  ): Promise<{ sourceRepo: string; isLinkedWorktree: boolean }> {
    const revParse = await git(cwd, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
      '--git-dir',
    ]);
    const [commonDir, gitDir] = revParse.stdout.trim().split(/\r?\n/);
    if (!commonDir || !gitDir) {
      throw new Error(`unable to resolve Git repository at ${cwd}`);
    }
    const isLinkedWorktree =
      (await canonicalPath(commonDir)) !== (await canonicalPath(gitDir));
    if (!isLinkedWorktree) {
      try {
        const top = await git(cwd, ['rev-parse', '--show-toplevel']);
        return { sourceRepo: top.stdout.trim(), isLinkedWorktree: false };
      } catch {
        // Bare repository (or inside .git): fall through to main worktree / commonDir.
      }
    }
    const list = await git(commonDir, ['worktree', 'list', '--porcelain']);
    const [first] = worktreePaths(list.stdout);
    return {
      sourceRepo: first ?? commonDir,
      isLinkedWorktree,
    };
  }

  private async tryResolveGitRepo(
    cwd: string,
  ): Promise<{ sourceRepo: string; isLinkedWorktree: boolean } | null> {
    try {
      return await this.resolveGitRepo(cwd);
    } catch {
      return null;
    }
  }
}

const BOUNDARY_GITIGNORE_CONTENT =
  '# Dreamux-managed worktrees — never repo content.\n*\n';

/**
 * A `.workspace/.gitignore` is "safe" only when it ignores everything in the
 * boundary: it must contain a bare `*` ignore-all line and NO `!`-negation that
 * could un-ignore worktree content (PR #186 review P2). A missing file is
 * unsafe (nothing is ignored yet). Comments and blank lines are ignored.
 */
async function boundaryGitignoreIsSafe(
  gitignorePath: string,
): Promise<boolean> {
  let content: string;
  try {
    content = await readFile(gitignorePath, 'utf8');
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
  let ignoresAll = false;
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (line.startsWith('!')) return false;
    if (line === '*') ignoresAll = true;
  }
  return ignoresAll;
}

async function retainedState(
  worktree: AgentEntityWorktreeIdentity,
): Promise<Extract<
  AgentEntityWorktreeCleanupState,
  'retained-dirty' | 'retained-unmerged'
> | null> {
  const unmerged = await git(worktree.path, ['ls-files', '-u']);
  if (unmerged.stdout.trim() !== '') return 'retained-unmerged';
  const status = await git(worktree.path, [
    'status',
    '--porcelain=v1',
    '-uall',
  ]);
  if (status.stdout.trim() !== '') return 'retained-dirty';
  return null;
}

function blockedReason(
  state: Extract<
    AgentEntityWorktreeCleanupState,
    'retained-dirty' | 'retained-unmerged'
  >,
): WorktreeCleanupBlockedReason {
  switch (state) {
    case 'retained-dirty':
      return 'dirty';
    case 'retained-unmerged':
      return 'unmerged';
  }
}

/**
 * Prove what a forced removal is about to delete.
 *
 * Non-forced removal can lean on Git's own refusal; a forced one cannot, so
 * the target is resolved and matched against the repository's worktree
 * registry first. A path that is the repository itself, or that Git does not
 * know as a worktree of it, fails loud rather than being removed — that is the
 * difference between reclaiming this Team's checkout and deleting somebody's
 * source tree.
 */
async function assertRemovableWorktree(input: {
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
  if (!(await isRegisteredWorktree(input.repo, target))) {
    throw new Error(
      'refusing to force-remove a path that is not a registered worktree of ' +
        `${input.repo}: ${input.path}`,
    );
  }
}

/** A missing checkout can still be registered, including through a symlinked parent. */
async function canonicalWorktreePath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!isNotFound(error)) throw error;
    return resolve(await canonicalPath(dirname(path)), basename(path));
  }
}

function worktreePaths(porcelain: string): string[] {
  const prefix = 'worktree ';
  return porcelain
    .split(/\r?\n/)
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length));
}

async function isRegisteredWorktree(
  repo: string,
  path: string,
): Promise<boolean> {
  const target = await canonicalWorktreePath(path);
  const result = await git(repo, ['worktree', 'list', '--porcelain']);
  for (const listed of worktreePaths(result.stdout)) {
    if ((await canonicalWorktreePath(listed)) === target) return true;
  }
  return false;
}

async function git(cwd: string, args: string[]): Promise<{ stdout: string }> {
  return execa('git', args, { cwd });
}

async function commonGitDir(repo: string): Promise<string> {
  const result = await git(repo, [
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir',
  ]);
  return result.stdout.trim();
}

/** One Git command whose process tree `signal` can end. */
async function gitTree(
  cwd: string,
  args: string[],
  signal: AbortSignal,
): Promise<void> {
  const outcome = await runForeground({
    command: 'git',
    args,
    cwd,
    signal,
  });
  if (outcome.code !== 0) {
    throw new Error(
      `git ${args.join(' ')} failed ${describeCommandExit(outcome)}`,
    );
  }
}

async function hasBranch(repo: string, branch: string): Promise<boolean> {
  try {
    await git(repo, ['rev-parse', '--verify', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
}

async function assertDirectory(path: string): Promise<void> {
  const info = await stat(path);
  if (!info.isDirectory()) {
    throw new Error(`cwd is not a directory: ${path}`);
  }
}

function validateWorktreeSlug(slug: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(slug)) {
    throw new Error(
      'worktree slug must be 1-64 ASCII letters, digits, dots, underscores, ' +
        `or dashes, starting with a letter or digit: ${slug}`,
    );
  }
  return slug;
}

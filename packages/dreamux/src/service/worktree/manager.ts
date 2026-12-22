import {
  access,
  constants as fsConstants,
  mkdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import type { DreamuxLogger } from '@excitedjs/dreamux-types';
import { errorInfo } from '@excitedjs/dreamux-utils';

import { isNotFound } from '../../platform/fs-errors.js';
import {
  isRealPathUnderDreamuxRoot,
  teamMateNameSegment,
} from '../../platform/paths.js';
import {
  assertRegisteredWorktree,
  assertRemovableWorktree,
  C_LOCALE_ENV,
  git,
  gitOk,
  isNotGitRepositoryError,
  listWorktrees,
  readCommonGitDir,
  readMainWorktreeEntry,
} from './git.js';
import {
  createPreparedWorktreeClaim,
  createPreparingLockReason,
  type PreparedWorktreeClaim,
  resolveCheckoutAdminDir,
  rollbackPreparedWorktreeLock,
} from './rollback-claim.js';
import {
  defaultWorkspaceWorkPath,
  directWorkspaceWorkPath,
  managedWorkspaceDir,
  managedWorkspaceGitignorePath,
  managedWorktreePath,
} from './paths.js';
import {
  readWorktreeSetup,
  runCancellableCommand,
  runWorktreeSetup,
  WorktreeTerminationError,
} from './setup.js';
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
    request?: TeamMateWorktreeRequest | undefined;
    signal?: AbortSignal | undefined;
    /**
     * Keep Git's `dreamux-preparing:<uuid>` worktree lock held on return so
     * callers that perform post-prepare occupancy checks can call
     * `creationClaim.commit()` right before persisting durable identity (or
     * `creationClaim.rollback()` if occupancy, commit, or persistence fails).
     */
    holdCreationLock?: boolean | undefined;
  }): Promise<TeamMateSharedWorkspace> {
    const sourceCwd = resolve(input.cwd);
    const mode = input.request?.mode ?? 'reuse-cwd';
    if (mode === 'reuse-cwd') {
      await assertDirectory(sourceCwd);
      return {
        sourceCwd,
        sourceRepo: await this.tryGitRoot(sourceCwd),
        runtimeCwd: sourceCwd,
        worktree: reuseCwdWorktree(sourceCwd, input.request?.cleanup ?? 'keep'),
        // Borrowed, never created: the directory had to exist to be used.
        createdCheckout: false,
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
    const { toplevel, gitRoot, setupRoot, isLinked, preserveSourceCwd } =
      await this.resolveGitRepo(sourceCwd);
    const sourceRepo = gitRoot;
    const canonicalRepoRoot = await realpath(sourceRepo);
    const slug = validateWorktreeSlug(input.teammateName);
    const branch =
      input.request?.branch ?? `dreamux/${teamMateNameSegment(slug)}`;
    const requestedBaseRef = input.request?.base_ref ?? 'HEAD';
    let effectiveBaseRef = requestedBaseRef;
    const path = managedWorktreePath({
      dispatcherWorkspace,
      canonicalRepoRoot,
      slug,
    });
    const exists = await pathExists(path);
    let creationClaim: PreparedWorktreeClaim | undefined;
    if (!exists) {
      input.signal?.throwIfAborted();
      // Setup config is read strictly from the trusted source checkout BEFORE
      // creating directories or running `git worktree add`, never from an
      // agent's own checked-out branch.
      const setup =
        setupRoot !== null ? await readWorktreeSetup(setupRoot) : null;
      await this.ensureWorkspaceBoundary(dispatcherWorkspace);
      await mkdir(dirname(path), { recursive: true });
      const branchExists = await gitOk(sourceRepo, [
        'rev-parse',
        '--verify',
        `refs/heads/${branch}`,
      ]);
      if (!branchExists && isLinked && toplevel !== null) {
        // Resolve HEAD / relative refs (e.g. HEAD~1) in the selected linked
        // checkout rather than against the main/bare repository.
        effectiveBaseRef = await this.resolveCommit(toplevel, requestedBaseRef);
      }
      input.signal?.throwIfAborted();
      // Bind creation ownership atomically inside `git worktree add` itself via
      // `--lock --reason dreamux-preparing:<uuid>`: Git writes this token into
      // the new admin dir before creating `path`, so rollback can prove exact
      // ownership without pre-creating an empty dir or writing files on error.
      const commonDir = await readCommonGitDir(sourceRepo);
      const lockReason = createPreparingLockReason();
      const addArgs = [
        'worktree',
        'add',
        '--lock',
        '--reason',
        lockReason,
        ...(branchExists ? [] : ['-b', branch]),
        path,
        branchExists ? branch : effectiveBaseRef,
      ];
      const rollbackAttempt = (message: string) =>
        rollbackPreparedWorktreeLock({
          commonDir,
          sourceRepo,
          path,
          lockReason,
          removeRegistered: (expectedAdminDir) =>
            this.rollbackCreatedWorktree(sourceRepo, path, expectedAdminDir),
          log: this.log,
          message,
        });
      try {
        if (input.signal !== undefined) {
          await runCancellableCommand({
            command: 'git',
            args: addArgs,
            cwd: sourceRepo,
            env: C_LOCALE_ENV,
            signal: input.signal,
            log: this.log,
          });
        } else {
          await git(sourceRepo, addArgs);
        }
        input.signal?.throwIfAborted();
        if (setup !== null) {
          await runWorktreeSetup({
            setup,
            sourceRepo: setupRoot!,
            worktreePath: path,
            signal: input.signal,
            log: this.log,
          });
        }
        const claim = createPreparedWorktreeClaim({
          commonDir,
          sourceRepo,
          path,
          lockReason,
          removeRegistered: (expectedAdminDir) =>
            this.rollbackCreatedWorktree(sourceRepo, path, expectedAdminDir),
          log: this.log,
          message: 'failed to remove unclaimed worktree checkout',
        });
        if (input.holdCreationLock) {
          creationClaim = claim;
        } else {
          await claim.commit();
        }
      } catch (error) {
        if (error instanceof WorktreeTerminationError) {
          this.log?.error(
            {
              source_repo: sourceRepo,
              worktree_path: path,
              err: errorInfo(error),
            },
            'skipping worktree rollback because child process tree termination could not be proven',
          );
          throw error;
        }
        await rollbackAttempt(
          input.signal?.aborted
            ? 'failed to remove newly created worktree after cancelled preparation'
            : 'failed to remove newly created worktree after setup failure',
        );
        throw error;
      }
    } else {
      await this.ensureWorkspaceBoundary(dispatcherWorkspace);
      await assertRegisteredWorktree({
        repo: sourceRepo,
        path,
        branch,
      });
    }
    return {
      // For normal linked checkouts, record the durable main checkout as
      // `sourceCwd` so cleanup and reopen survive parent deletion. For bare or
      // `--separate-git-dir` layouts where `commonDir` has no main checkout,
      // keep `toplevel` as `sourceCwd` (preserving local setup discovery while
      // it exists) and fall back to durable `sourceRepo` if it disappears.
      sourceCwd:
        preserveSourceCwd && toplevel !== null
          ? toplevel
          : isLinked
            ? sourceRepo
            : sourceCwd,
      sourceRepo,
      runtimeCwd: path,
      createdCheckout: !exists,
      ...(creationClaim !== undefined ? { creationClaim } : {}),
      worktree: {
        mode: 'managed',
        slug,
        path,
        branch,
        base_ref: effectiveBaseRef,
        cleanup: input.request?.cleanup ?? 'delete-on-close',
        cleanup_state: 'managed-active',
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
      // A plain work directory, not a checkout: there is nothing to reclaim.
      createdCheckout: false,
    };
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
    const force = options.force === true;
    try {
      const assessment = await this.assessCleanup(identity);
      if (assessment.status === 'terminal') return assessment.worktree;
      if (assessment.status === 'blocked' && !force) return assessment.worktree;
      const repo =
        identity.source_repo ?? (await this.gitRoot(identity.source_cwd));
      await this.removeRegisteredWorktree(repo, worktree.path, force);
      return { ...worktree, cleanup_state: 'deleted', cleanup_error: null };
    } catch (err) {
      // Git's non-forced removal is the final authority. Re-read the cheap
      // dirty/unmerged facts before classifying its refusal as operational. A
      // terminal/blocked result is durable truth, not an infinite retry.
      try {
        const latest = await this.assessCleanup(identity);
        if (
          latest.status === 'terminal' ||
          (!force && latest.status === 'blocked')
        ) {
          return latest.worktree;
        }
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
   * state. Team dissolve uses this authoritative capability before admission
   * and repeats it after every already-admitted shared-worktree writer is idle.
   */
  async assessCleanup(identity: {
    source_cwd: string;
    source_repo: string | null;
    worktree: AgentEntityWorktreeIdentity;
  }): Promise<WorktreeCleanupAssessment> {
    const worktree = identity.worktree;
    if (worktree.mode !== 'managed') {
      return { status: 'terminal', worktree };
    }
    if (worktree.cleanup !== 'delete-on-close') {
      return {
        status: 'terminal',
        worktree: { ...worktree, cleanup_state: 'kept', cleanup_error: null },
      };
    }
    const repo =
      identity.source_repo ?? (await this.gitRoot(identity.source_cwd));
    if (!(await pathExists(worktree.path))) {
      const registered = (await listWorktrees(repo)).some(
        (entry) => resolve(entry.path) === resolve(worktree.path),
      );
      if (!registered) {
        return {
          status: 'terminal',
          worktree: {
            ...worktree,
            cleanup_state: 'deleted',
            cleanup_error: null,
          },
        };
      }
    }
    const blocked = await retainedState(worktree);
    if (blocked === null) return { status: 'eligible' };
    return {
      status: 'blocked',
      reason: blockedReason(blocked),
      worktree: { ...worktree, cleanup_state: blocked, cleanup_error: null },
    };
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
   * Remove a newly created, unclaimed worktree checkout after verifying its
   * registry membership and (when supplied) that `<path>/.git` still points to
   * the exact `expectedAdminDir` immediately before invoking Git with single
   * `--force` (never `--force --force`, so locked foreign checkouts are never
   * bypassed).
   */
  async rollbackCreatedWorktree(
    sourceRepo: string,
    path: string,
    expectedAdminDir?: string,
  ): Promise<void> {
    await this.removeRegisteredWorktree(
      sourceRepo,
      path,
      true,
      expectedAdminDir,
    );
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
    expectedAdminDir?: string,
  ): Promise<void> {
    if (force) await assertRemovableWorktree({ repo, path });
    const commonDir = await readCommonGitDir(repo);
    if (expectedAdminDir !== undefined) {
      const currentAdmin = await resolveCheckoutAdminDir(path);
      if (currentAdmin !== expectedAdminDir) {
        throw new Error(
          `refusing to remove worktree whose admin link changed before removal: ${path}`,
        );
      }
    }
    await git(commonDir, [
      'worktree',
      'remove',
      ...(force ? ['--force'] : []),
      path,
    ]);
  }

  private async resolveCommit(cwd: string, ref: string): Promise<string> {
    const result = await git(resolve(cwd), [
      'rev-parse',
      '--verify',
      `${ref}^{commit}`,
    ]);
    return result.stdout.trim();
  }

  /**
   * Resolve a path inside any Git repository (main worktree, linked worktree,
   * `--separate-git-dir`, or bare repository) into its durable repository root
   * (`gitRoot`), its checkout root (`toplevel`, null when not in a work tree),
   * where `.dreamux-worktree.json` lives (`setupRoot`), and whether `cwd` is a
   * linked checkout distinct from `gitRoot`.
   */
  private async resolveGitRepo(cwd: string): Promise<{
    toplevel: string | null;
    gitRoot: string;
    setupRoot: string | null;
    isLinked: boolean;
    preserveSourceCwd: boolean;
  }> {
    const commonDir = await readCommonGitDir(cwd);
    const canonicalCommonDir = await realpath(commonDir);
    const mainEntry = await readMainWorktreeEntry(cwd);
    const insideWorkTree =
      (await git(cwd, ['rev-parse', '--is-inside-work-tree'])).stdout.trim() ===
      'true';
    const toplevel = insideWorkTree
      ? (await git(cwd, ['rev-parse', '--show-toplevel'])).stdout.trim()
      : null;

    const mainHasNoSeparateCheckout =
      mainEntry === undefined ||
      mainEntry.bare ||
      (await realpath(mainEntry.path).catch(() => resolve(mainEntry.path))) ===
        canonicalCommonDir;
    if (mainHasNoSeparateCheckout) {
      return {
        toplevel,
        gitRoot: commonDir,
        setupRoot: toplevel,
        isLinked: toplevel !== null,
        preserveSourceCwd: toplevel !== null,
      };
    }

    const mainRoot = mainEntry.path;
    const isLinked =
      toplevel !== null &&
      (await realpath(toplevel)) !== (await realpath(mainRoot));
    return {
      toplevel,
      gitRoot: mainRoot,
      setupRoot: mainRoot,
      isLinked,
      preserveSourceCwd: false,
    };
  }

  private async gitRoot(cwd: string): Promise<string> {
    return (await this.resolveGitRepo(cwd)).gitRoot;
  }

  /**
   * Return the repository root when `cwd` is inside a Git repository, `null`
   * when Git reports it is not a Git repository, and rethrow operational
   * failures (such as `EACCES` on `.git` metadata).
   */
  async probeGitRoot(cwd: string): Promise<string | null> {
    try {
      return await this.gitRoot(cwd);
    } catch (error) {
      if (!isNotGitRepositoryError(error)) throw error;
      // Git treats an unreadable `.git` directory as "not a git repository".
      // Re-check a direct `.git` entry so permission errors propagate loudly.
      const dotGit = join(resolve(cwd), '.git');
      try {
        const info = await stat(dotGit);
        await access(
          dotGit,
          info.isDirectory()
            ? fsConstants.R_OK | fsConstants.X_OK
            : fsConstants.R_OK,
        );
      } catch (dotGitErr) {
        if (!isNotFound(dotGitErr)) throw dotGitErr;
      }
      return null;
    }
  }

  private async tryGitRoot(cwd: string): Promise<string | null> {
    try {
      return await this.gitRoot(cwd);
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

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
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

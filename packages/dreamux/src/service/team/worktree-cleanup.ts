import type { WorktreeManager } from '../worktree/manager.js';
import type { TeamRecordHandle } from './store.js';

/**
 * Finish a closed Team's pending worktree cleanup using its loaded record.
 * Live dissolve, abandoned creation, and startup recovery share this operation;
 * recovery never constructs a Team. A cleanup failure leaves the pending fact
 * and its force authorization unchanged for the next start.
 */
export async function settleTeamWorktreeCleanup(
  handle: TeamRecordHandle,
  worktrees: WorktreeManager,
): Promise<void> {
  const record = handle.current;
  if (record === null || record.worktree.cleanup_state !== 'cleanup-pending')
    return;
  const cleaned = await worktrees.cleanup(
    {
      source_cwd: record.repo_cwd,
      source_repo: record.source_repo,
      worktree: record.worktree,
    },
    { force: record.worktree_cleanup_force },
  );
  if (cleaned.cleanup_state === 'retained-error') {
    throw new Error(cleaned.cleanup_error ?? 'managed worktree cleanup failed');
  }
  await handle.update({
    worktree: { ...cleaned, cleanup_error: null },
    cleanupForce: false,
  });
}

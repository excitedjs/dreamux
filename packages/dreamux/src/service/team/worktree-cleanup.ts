import { errorMessage } from '@excitedjs/dreamux-utils';

import type {
  BlockedMemberWorktree,
  WorktreeManager,
} from '../worktree/manager.js';
import { TeamDissolveBlockedError, TeamDissolveFailedError } from './errors.js';
import type { TeamRecordHandle, TeamRecordUpdate } from './store.js';
import type { TeamRecord } from './types.js';

/**
 * Refuse a non-forced dissolve while any checkout it would reclaim holds work:
 * the Team's own managed checkout and every member checkout, named together so
 * the caller learns everything to commit or move in one answer.
 */
export async function assertTeamWorktreesCleanForDissolve(input: {
  record: TeamRecord;
  worktrees: WorktreeManager;
  assessMembers: () => Promise<readonly BlockedMemberWorktree[]>;
}): Promise<void> {
  let teamReason;
  let blockedMembers;
  try {
    const team = await input.worktrees.assessCleanup({
      source_cwd: input.record.repo_cwd,
      source_repo: input.record.source_repo,
      worktree: input.record.worktree,
    });
    teamReason = team.status === 'blocked' ? team.reason : null;
    blockedMembers = await input.assessMembers();
  } catch (error) {
    // The caller waits on this read, so it is an answer rather than a log
    // line: a moved source checkout has to reach whoever asked, or dissolve
    // reports a wall with no reason.
    throw new TeamDissolveFailedError(
      `Team worktree assessment failed: ${errorMessage(error)}`,
    );
  }
  if (teamReason !== null || blockedMembers.length > 0) {
    throw new TeamDissolveBlockedError(teamReason, blockedMembers);
  }
}

/**
 * The closed record a dissolve or an abandoned creation commits.
 *
 * A managed checkout the record still says exists becomes `cleanup-pending`
 * with the close's `force`, which is the whole authorization
 * {@link settleTeamWorktreeCleanup} later acts on, now or after a restart.
 * Whether it is then removed, kept, or retained is that settle's answer.
 */
export function closedTeamRecordPatch(
  record: TeamRecord,
  note: string,
  force: boolean,
): TeamRecordUpdate {
  const owesReclaim =
    record.worktree.mode === 'managed' &&
    record.worktree.cleanup_state !== 'deleted';
  return {
    status: 'closed',
    closedAt: Date.now(),
    closeNote: note,
    worktree: owesReclaim
      ? {
          ...record.worktree,
          cleanup_state: 'cleanup-pending',
          cleanup_error: null,
        }
      : record.worktree,
    cleanupForce: owesReclaim && force,
  };
}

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

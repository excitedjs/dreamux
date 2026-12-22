import { errorMessage } from '@excitedjs/dreamux-utils';
import type { DreamuxLogger } from '@excitedjs/dreamux-types';
import { errorInfo } from '@excitedjs/dreamux-utils';
import type { BlockedMemberWorktree } from '../agent/worktree-cleanup.js';
import type {
  WorktreeCleanupAssessment,
  WorktreeManager,
} from '../worktree/manager.js';
import { TeamDissolveBlockedError, TeamDissolveFailedError } from './errors.js';
import type { TeamRecordHandle, TeamRecordUpdate } from './store.js';
import type { TeamRecord } from './types.js';

/** Assess a Team record's own managed worktree, surfacing operational errors as dissolve failures. */
async function assessTeamWorktree(
  record: TeamRecord,
  worktrees: WorktreeManager,
): Promise<WorktreeCleanupAssessment> {
  try {
    return await worktrees.assessCleanup({
      source_cwd: record.repo_cwd,
      source_repo: record.source_repo,
      worktree: record.worktree,
    });
  } catch (error) {
    // The caller waits on this read now, so it is an answer rather than a
    // log line: a moved source checkout or an unregistered worktree has to
    // reach whoever asked, or `/dissolve` reports a wall with no reason.
    throw new TeamDissolveFailedError(
      `Team worktree assessment failed: ${errorMessage(error)}`,
    );
  }
}

/**
 * Non-forced dissolve precheck across the Team's own managed worktree and
 * every member's remaining managed `delete-on-close` worktree.
 */
export async function assertTeamWorktreesCleanForDissolve(input: {
  record: TeamRecord;
  worktrees: WorktreeManager;
  assessMembers: () => Promise<readonly BlockedMemberWorktree[]>;
}): Promise<void> {
  const assessment = await assessTeamWorktree(input.record, input.worktrees);
  const teamReason = assessment.status === 'blocked' ? assessment.reason : null;
  let blockedMembers: readonly BlockedMemberWorktree[];
  try {
    blockedMembers = await input.assessMembers();
  } catch (error) {
    throw new TeamDissolveFailedError(
      `Team member worktree assessment failed: ${errorMessage(error)}`,
    );
  }
  if (teamReason !== null || blockedMembers.length > 0) {
    throw new TeamDissolveBlockedError(teamReason, blockedMembers);
  }
}

/**
 * Compute the closed-record worktree fields a dissolve commits.
 *
 * Re-reads `assessTeamWorktree` rather than reusing the precheck answer because
 * a forced dissolve skips precheck and a non-forced one does not thread it
 * forward. A `blocked` result is treated the same as `eligible` once dissolve
 * is admitted: `WorktreeManager.cleanup()` after child teardown decides whether
 * a still-dirty worktree is removed or retained.
 */
export async function teamDissolveRecordPatch(input: {
  record: TeamRecord;
  worktrees: WorktreeManager;
  note: string;
  force: boolean;
}): Promise<TeamRecordUpdate> {
  const assessment = await assessTeamWorktree(input.record, input.worktrees);
  const worktree =
    assessment.status === 'terminal'
      ? assessment.worktree
      : {
          ...input.record.worktree,
          cleanup_state: 'cleanup-pending' as const,
          cleanup_error: null,
        };
  return {
    status: 'closed',
    closedAt: Date.now(),
    closeNote: input.note,
    worktree,
    cleanupForce: assessment.status !== 'terminal' && input.force,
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

/**
 * Reclaim closed member worktrees and then the Team's own checkout after
 * dissolve stop attempts have finished, logging each step independently.
 */
export async function reclaimDissolvedTeamWorktrees(input: {
  dispatcherId: string;
  teamId: string;
  record: TeamRecordHandle;
  worktrees: WorktreeManager;
  cleanupMembers: () => Promise<void>;
  log: DreamuxLogger;
}): Promise<void> {
  try {
    await input.cleanupMembers();
  } catch (error) {
    input.log.error(
      {
        dispatcher_id: input.dispatcherId,
        team_id: input.teamId,
        err: errorInfo(error),
      },
      'Team member managed worktree cleanup failed',
    );
  }
  try {
    await settleTeamWorktreeCleanup(input.record, input.worktrees);
  } catch (error) {
    input.log.error(
      {
        dispatcher_id: input.dispatcherId,
        team_id: input.teamId,
        err: errorInfo(error),
      },
      'Team managed worktree cleanup failed',
    );
  }
}

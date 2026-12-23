import type { AgentEntityWorktreeIdentity } from '../agent/identity.js';

export interface TeamMateWorktreeRequest {
  mode: 'reuse-cwd' | 'managed';
  base_ref?: string | undefined;
  branch?: string | undefined;
  cleanup?: 'keep' | 'delete-on-close' | undefined;
}

export type WorktreeCleanupBlockedReason = 'dirty' | 'unmerged';

/** One Team member whose managed `delete-on-close` worktree blocks dissolve. */
export interface BlockedMemberWorktree {
  readonly name: string;
  readonly reason: WorktreeCleanupBlockedReason;
}

/** True when a worktree record still owns an undeleted managed `delete-on-close` checkout. */
export function hasPendingManagedCleanup(
  worktree: Pick<
    AgentEntityWorktreeIdentity,
    'mode' | 'cleanup' | 'cleanup_state'
  >,
): boolean {
  return (
    worktree.mode === 'managed' &&
    worktree.cleanup === 'delete-on-close' &&
    worktree.cleanup_state !== 'deleted'
  );
}

import { errorMessage } from '@excitedjs/dreamux-utils';

import {
  collectShutdownFailure,
  throwShutdownFailures,
} from '../../platform/shutdown-errors.js';
import { worktreeNeedsMaterialize } from '../agent/identity.js';
import type { TeammateCollection } from '../agent/index.js';
import type { WorktreeManager } from '../worktree/manager.js';
import { TeamDissolveBlockedError, TeamDissolveFailedError } from './errors.js';
import type { TeamRecordHandle, TeamRecordUpdate } from './store.js';
import { owesTeamWorktreeCleanup, type TeamRecord } from './types.js';

export interface TeamWorktreeDeps {
  readonly teamId: string;
  readonly record: TeamRecordHandle;
  readonly worktrees: WorktreeManager;
  readonly members: Pick<
    TeammateCollection,
    'assessWorktrees' | 'reclaimWorktrees'
  >;
}

/**
 * Single owner of one Team's managed worktree lifecycle: single-flight
 * materialization and cancellation, dissolve cleanliness precheck, and
 * post-close reclamation across the Team and its members.
 */
export class TeamWorktree {
  /** All turns join creation. Dissolve and host stop cancel and await it. */
  private creating: {
    controller: AbortController;
    task: Promise<void>;
  } | null = null;

  constructor(private readonly deps: TeamWorktreeDeps) {}

  get isMaterializing(): boolean {
    return this.creating !== null;
  }

  /**
   * Finish an interrupted creation on the first turn, never on rebuild.
   * A second turn sees the same promise even while the record is changing.
   */
  async materialize(): Promise<void> {
    if (this.creating !== null) return this.creating.task;
    if (!worktreeNeedsMaterialize(this.mustRecord().worktree)) return;
    const controller = new AbortController();
    const task = this.create(controller.signal).finally(() => {
      this.creating = null;
    });
    this.creating = { controller, task };
    return task;
  }

  async cancelMaterialize(): Promise<void> {
    const creation = this.creating;
    if (creation === null) return;
    creation.controller.abort(
      new Error(
        `Team ${JSON.stringify(this.deps.teamId)} stopped while its worktree was being created`,
      ),
    );
    // The creating turn reports the failure. Close needs its settled record.
    await creation.task.catch(() => undefined);
  }

  /**
   * Refuse a non-forced dissolve while any checkout it would reclaim holds work:
   * the Team's own managed checkout and every member checkout, named together so
   * the caller learns everything to commit or move in one answer.
   */
  async assertCleanForDissolve(): Promise<void> {
    const record = this.mustRecord();
    let teamReason;
    let blockedMembers;
    try {
      const team = await this.deps.worktrees.assessCleanup({
        source_cwd: record.repo_cwd,
        source_repo: record.source_repo,
        worktree: record.worktree,
      });
      teamReason = team.status === 'blocked' ? team.reason : null;
      blockedMembers = await this.deps.members.assessWorktrees();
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

  /** Only after every runtime stop has been attempted may force discard work. */
  async reclaimAll(force: boolean): Promise<void> {
    const failures: unknown[] = [];
    await collectShutdownFailure(failures, () =>
      this.deps.members.reclaimWorktrees(force),
    );
    await collectShutdownFailure(failures, () =>
      settleTeamWorktreeCleanup(this.deps.record, this.deps.worktrees),
    );
    throwShutdownFailures(
      failures,
      `Team ${JSON.stringify(this.deps.teamId)} worktree cleanup failed`,
    );
  }

  private async create(signal: AbortSignal): Promise<void> {
    await settleTeamWorktreeCleanup(this.deps.record, this.deps.worktrees);
    await this.deps.worktrees.materialize(
      this.mustRecord(),
      signal,
      (worktree) => this.deps.record.update({ worktree }),
    );
  }

  private mustRecord(): TeamRecord {
    const current = this.deps.record.current;
    if (current === null) {
      throw new Error(`Team ${JSON.stringify(this.deps.teamId)} is not booted`);
    }
    return current;
  }
}

/**
 * The closed record a dissolve or an abandoned creation commits.
 *
 * A `delete-on-close` checkout the record still says exists becomes
 * `cleanup-pending` with the close's `force`, which is the whole authorization
 * {@link settleTeamWorktreeCleanup} later acts on, now or after a restart; an
 * active `keep` checkout settles directly to `kept`. A checkout still preparing
 * was never activated: preserve that fact so cleanup removes its matching Git
 * registration regardless of `cleanup`, even after restart.
 */
export function closedTeamRecordPatch(
  record: TeamRecord,
  note: string,
  force: boolean,
): TeamRecordUpdate {
  const activeManaged =
    record.worktree.mode === 'managed' &&
    record.worktree.cleanup_state !== 'deleted' &&
    !owesTeamWorktreeCleanup(record);
  const pendingReclaim =
    activeManaged && record.worktree.cleanup === 'delete-on-close';
  return {
    status: 'closed',
    closedAt: Date.now(),
    closeNote: note,
    worktree: !activeManaged
      ? record.worktree
      : pendingReclaim
        ? {
            ...record.worktree,
            cleanup_state: 'cleanup-pending',
            cleanup_error: null,
          }
        : {
            ...record.worktree,
            cleanup_state: 'kept',
            cleanup_error: null,
          },
    cleanupForce: pendingReclaim && force,
  };
}

/**
 * Finish an interrupted creation or a closed Team's pending cleanup using
 * its loaded record. Recovery never constructs a Team. A cleanup failure
 * leaves the pending fact and its authorization unchanged for the next start.
 */
export async function settleTeamWorktreeCleanup(
  handle: TeamRecordHandle,
  worktrees: WorktreeManager,
): Promise<void> {
  const record = handle.current;
  if (record === null || !owesTeamWorktreeCleanup(record)) return;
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

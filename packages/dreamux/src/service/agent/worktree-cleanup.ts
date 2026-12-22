/**
 * Member-scoped managed worktree assessment, post-dissolve cleanup, and
 * unclaimed-checkout rollback.
 *
 * Mirrors `service/team/worktree-cleanup.ts`: keeps the collection class
 * focused on membership, materialization, and lifecycle coordination while
 * giving member worktree reclamation one named owner.
 */
import type { DreamuxLogger } from '@excitedjs/dreamux-types';
import type { DreamuxConfig } from '../../config/config.js';
import { ServerShuttingDownError } from '../../platform/errors.js';
import { collectShutdownFailure } from '../../platform/shutdown-errors.js';
import type {
  WorktreeCleanupBlockedReason,
  WorktreeManager,
} from '../worktree/manager.js';
import {
  assertManagedWorktreeAvailable,
  resolveSpawnWorkspace,
} from '../worktree/workspaces.js';
import type { AgentServiceFactory, UnbuiltAgent } from './factory.js';
import type { AgentEntityIdentity } from './identity.js';
import type { AgentEntityCollectionStore } from './store.js';
import type {
  SpawnTeamMateInput,
  TeamMateSharedWorkspace,
  TeamWorkspaceLoan,
} from './types.js';

/** One Team member whose managed `delete-on-close` worktree blocks dissolve. */
export interface BlockedMemberWorktree {
  readonly name: string;
  readonly reason: WorktreeCleanupBlockedReason;
}

/** True when a member owns a managed `delete-on-close` worktree policy. */
function isManagedDeleteOnClose(identity: AgentEntityIdentity): boolean {
  return (
    identity.worktree.mode === 'managed' &&
    identity.worktree.cleanup === 'delete-on-close'
  );
}

/** True when a member still owns an undeleted managed `delete-on-close` checkout. */
function hasPendingManagedCleanup(identity: AgentEntityIdentity): boolean {
  return (
    isManagedDeleteOnClose(identity) &&
    identity.worktree.cleanup_state !== 'deleted'
  );
}

/**
 * Assess every member's non-terminal managed `delete-on-close` worktree
 * without materializing cold or closed entities.
 */
export async function assessMemberWorktrees(input: {
  identities: readonly AgentEntityIdentity[];
  worktrees: WorktreeManager;
}): Promise<BlockedMemberWorktree[]> {
  const blocked: BlockedMemberWorktree[] = [];
  for (const identity of input.identities) {
    if (!hasPendingManagedCleanup(identity)) continue;
    const assessment = await input.worktrees.assessCleanup(identity);
    if (assessment.status === 'blocked') {
      blocked.push({ name: identity.name, reason: assessment.reason });
    }
  }
  return blocked;
}

/**
 * Close never-materialized Team members directly through `UnbuiltAgent.close`
 * without constructing services, running launch hooks, or starting runtimes.
 */
export async function closeColdMembersForDissolve(input: {
  dispatcherId: string;
  teamId: string;
  note: string;
  names: readonly string[];
  heldNames: ReadonlySet<string>;
  store: Pick<AgentEntityCollectionStore, 'entityDir'>;
  agentServiceFactory: AgentServiceFactory;
  onState: (identity: AgentEntityIdentity) => void;
  failures: unknown[];
}): Promise<void> {
  for (const name of input.names) {
    if (input.heldNames.has(name)) continue;
    await collectShutdownFailure(input.failures, async () => {
      const unbuilt = await input.agentServiceFactory.open({
        location: { dir: input.store.entityDir(name), expectedName: name },
        role: 'teammate',
      });
      if (unbuilt === null) return;
      if (
        unbuilt.identity.dispatcher_id !== input.dispatcherId ||
        unbuilt.identity.team_id !== input.teamId ||
        unbuilt.identity.status === 'closed'
      ) {
        return;
      }
      const closed = await unbuilt.close(input.note);
      if (closed.status !== unbuilt.identity.status) input.onState(closed);
    });
  }
}

/**
 * Reclaim every durably `closed` member's remaining managed `delete-on-close`
 * worktree after all Team runtimes have stopped.
 *
 * Reads each member directory independently so one unreadable identity file
 * never blocks cleanup of the remaining readable members. Members whose
 * runtime stop failed remain unclosed and are skipped; closed records with
 * `reuse-cwd`, `cleanup: "keep"`, or `cleanup_state: "deleted"` are skipped
 * untouched.
 */
export async function cleanupClosedMemberWorktrees(input: {
  dispatcherId: string;
  teamId: string;
  names: readonly string[];
  store: Pick<AgentEntityCollectionStore, 'entityDir'>;
  agentServiceFactory: AgentServiceFactory;
  log: DreamuxLogger;
  force: boolean;
}): Promise<void> {
  const cleanupOptions = input.force ? { force: true } : undefined;
  for (const name of input.names) {
    try {
      const unbuilt = await input.agentServiceFactory.open({
        location: {
          dir: input.store.entityDir(name),
          expectedName: name,
        },
        role: 'teammate',
      });
      if (unbuilt === null) continue;
      const identity = unbuilt.identity;
      if (
        identity.dispatcher_id !== input.dispatcherId ||
        identity.team_id !== input.teamId
      ) {
        continue;
      }
      if (identity.status !== 'closed' || !hasPendingManagedCleanup(identity)) {
        continue;
      }
      const updated = await unbuilt.cleanupWorktree(cleanupOptions);
      const state = updated.worktree.cleanup_state;
      if (
        state === 'retained-error' ||
        (input.force && state !== 'deleted' && state !== 'kept')
      ) {
        input.log.error(
          {
            dispatcher_id: input.dispatcherId,
            team_id: input.teamId,
            teammate: identity.name,
            path: updated.worktree.path,
            cleanup_state: state,
            cleanup_error: updated.worktree.cleanup_error,
          },
          'Team member managed worktree cleanup failed',
        );
      }
    } catch (error) {
      input.log.error(
        {
          dispatcher_id: input.dispatcherId,
          team_id: input.teamId,
          teammate: name,
          err: error,
        },
        'Team member managed worktree cleanup failed',
      );
    }
  }
}

/**
 * Prepare a new TeamMate's workspace, verify sibling occupancy, and commit its
 * initial durable identity — rolling back any freshly created checkout if
 * shutdown, occupancy, or persistence fails before the identity is claimed.
 */
export async function createMemberWithPreparedWorkspace(input: {
  config: DreamuxConfig;
  dispatcherId: string;
  teamId: string | null;
  name: string;
  agentRuntime: string;
  identityPrompt: string | null;
  request: SpawnTeamMateInput;
  teamWorkspace: TeamWorkspaceLoan | null;
  signal: AbortSignal;
  isClosing: () => boolean;
  store: Pick<
    AgentEntityCollectionStore,
    'entityDir' | 'entity' | 'findManagedWorktreeOwner'
  >;
  agentServiceFactory: AgentServiceFactory;
  worktrees: WorktreeManager;
  log: DreamuxLogger;
}): Promise<UnbuiltAgent> {
  const workspace = await resolveSpawnWorkspace({
    config: input.config,
    worktrees: input.worktrees,
    dispatcherId: input.dispatcherId,
    name: input.name,
    request: input.request,
    teamWorkspace: input.teamWorkspace,
    signal: input.signal,
    holdCreationLock: true,
  });
  try {
    if (input.isClosing()) {
      throw new ServerShuttingDownError(
        `dispatcher '${input.dispatcherId}' is shutting down`,
      );
    }
    await assertManagedWorktreeAvailable({
      siblings: input.store,
      name: input.name,
      worktree: workspace.worktree,
    });
    // Verify ownership and release the preparation lock BEFORE persisting the
    // initial durable identity so a lost/replaced lock or unlock failure never
    // leaves a durable `managed-active` member pointing at a foreign checkout.
    await workspace.creationClaim?.commit();
    return await input.agentServiceFactory.create({
      location: {
        dir: input.store.entityDir(input.name),
        expectedName: input.name,
      },
      creation: {
        name: input.name,
        teamId: input.teamId,
        agentRuntime: input.agentRuntime,
        sourceCwd: workspace.sourceCwd,
        sourceRepo: workspace.sourceRepo,
        cwd: workspace.runtimeCwd,
        runtimeCwd: workspace.runtimeCwd,
        worktree: workspace.worktree,
        intent: input.request.intent,
        identityPrompt: input.identityPrompt,
        skillSources: input.request.skillSources,
        status: 'stopped',
      },
      role: 'teammate',
    });
  } catch (error) {
    await discardUnclaimedMemberCheckout({
      dispatcherId: input.dispatcherId,
      teamId: input.teamId,
      name: input.name,
      workspace,
      store: input.store,
      log: input.log,
    });
    throw error;
  }
}

/** Undo a freshly prepared managed checkout if no member identity ever claimed it. */
async function discardUnclaimedMemberCheckout(input: {
  dispatcherId: string;
  teamId: string | null;
  name: string;
  workspace: TeamMateSharedWorkspace;
  store: Pick<AgentEntityCollectionStore, 'entity'>;
  log: DreamuxLogger;
}): Promise<void> {
  if (!input.workspace.createdCheckout) return;
  const creationClaim = input.workspace.creationClaim;
  if (creationClaim === undefined) return;
  try {
    // Guard against deleting a checkout whose identity already landed on disk.
    if ((await input.store.entity(input.name).read()) !== null) return;
    await creationClaim.rollback();
  } catch (cleanupError) {
    input.log.warn(
      {
        err: cleanupError,
        dispatcher_id: input.dispatcherId,
        team_id: input.teamId,
        teammate: input.name,
        path: input.workspace.worktree.path,
      },
      'prepared TeamMate worktree was left behind',
    );
  }
}

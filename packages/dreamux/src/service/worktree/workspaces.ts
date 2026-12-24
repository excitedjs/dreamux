import { realpath, stat } from 'node:fs/promises';
import {
  defaultWorkspaceEnabled,
  type DreamuxConfig,
} from '../../config/config.js';
import { ValidationError } from '../../platform/errors.js';
import { isNotFound } from '../../platform/fs-errors.js';
import type { AgentEntityIdentity } from '../agent/identity.js';
import type {
  AgentEntityCollectionStore,
  AgentIdentityUpdateInput,
} from '../agent/store.js';
import type {
  SpawnTeamMateInput,
  TeamMateSharedWorkspace,
  TeamWorkspaceLoan,
} from '../agent/types.js';
import { ensureDispatcherWorkspace } from '../dispatcher-workspace.js';
import { reuseCwdWorktree, WorktreeManager } from './manager.js';

export async function resolveSpawnWorkspace(input: {
  config: DreamuxConfig;
  worktrees: WorktreeManager;
  dispatcherId: string;
  name: string;
  request: SpawnTeamMateInput;
  teamWorkspace?: TeamWorkspaceLoan | null;
  signal?: AbortSignal | undefined;
  holdCreationLock?: boolean | undefined;
}): Promise<TeamMateSharedWorkspace> {
  const explicitCwd = parseExplicitCwd(input.request.cwd);
  const teamWorkspace = input.teamWorkspace ?? null;
  if (teamWorkspace !== null) {
    if (input.request.worktree === undefined && explicitCwd === null) {
      return {
        ...teamWorkspace,
        worktree: reuseCwdWorktree(teamWorkspace.runtimeCwd),
        createdCheckout: false,
      };
    }
    const managedMode =
      (input.request.worktree?.mode ?? 'reuse-cwd') === 'managed';
    return input.worktrees.prepare({
      dispatcherId: input.dispatcherId,
      teammateName: input.name,
      cwd: explicitCwd ?? teamWorkspace.runtimeCwd,
      ...(managedMode
        ? {
            dispatcherWorkspace: await ensureDispatcherWorkspace(
              input.config,
              input.dispatcherId,
            ),
          }
        : {}),
      request: input.request.worktree,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(input.holdCreationLock ? { holdCreationLock: true } : {}),
    });
  }
  if (input.request.worktree === undefined && explicitCwd === null) {
    return input.worktrees.prepareDefaultWorkspace({
      dispatcherWorkspace: await ensureDispatcherWorkspace(
        input.config,
        input.dispatcherId,
      ),
      slug: input.name,
      workspaceEnabled: defaultWorkspaceEnabled(
        input.config,
        input.dispatcherId,
      ),
    });
  }
  const managedMode =
    (input.request.worktree?.mode ?? 'reuse-cwd') === 'managed';
  const dispatcherWorkspace =
    explicitCwd === null || managedMode
      ? await ensureDispatcherWorkspace(input.config, input.dispatcherId)
      : undefined;
  return input.worktrees.prepare({
    dispatcherId: input.dispatcherId,
    teammateName: input.name,
    cwd: explicitCwd ?? dispatcherWorkspace!,
    ...(managedMode && dispatcherWorkspace !== undefined
      ? { dispatcherWorkspace }
      : {}),
    request: input.request.worktree,
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    ...(input.holdCreationLock ? { holdCreationLock: true } : {}),
  });
}

function parseExplicitCwd(cwd: string | undefined): string | null {
  if (cwd === undefined) return null;
  if (cwd.trim() === '') {
    throw new ValidationError("param 'path' must be a non-empty string");
  }
  return cwd;
}

/**
 * Compute the patch that recovers a managed worktree whose checkout was
 * deleted, or the empty patch when there is nothing to recover.
 *
 * Returns a patch rather than writing it: the caller holds the one write
 * authority over this entity's identity (`AgentRuntimeStateStore.update`),
 * and a second writer reaching back into the identity store from inside this
 * function would be the nested `update()` call `TransactionalStore`'s own
 * `change` contract forbids.
 */
export async function reprepareDeletedManagedWorktree(input: {
  config: DreamuxConfig;
  /**
   * The collection's own occupancy query: the name of whichever sibling
   * already owns a given managed worktree path, or `null` when it is free.
   * Absent for an owner-root Agent (the dispatcher Agent, a TeamLeader),
   * which has no sibling collection.
   */
  siblings: Pick<AgentEntityCollectionStore, 'findManagedWorktreeOwner'> | null;
  worktrees: WorktreeManager;
  identity: AgentEntityIdentity;
  signal?: AbortSignal | undefined;
  onPrepared?: (workspace: TeamMateSharedWorkspace) => void;
}): Promise<AgentIdentityUpdateInput> {
  if (
    input.identity.worktree.mode !== 'managed' ||
    input.identity.worktree.cleanup_state !== 'deleted'
  ) {
    return {};
  }
  const sourceCwd = await resolveReopenSourceCwd(
    input.identity,
    input.worktrees,
  );
  const workspace = await input.worktrees.prepare({
    dispatcherId: input.identity.dispatcher_id,
    teammateName: input.identity.name,
    cwd: sourceCwd,
    dispatcherWorkspace: await ensureDispatcherWorkspace(
      input.config,
      input.identity.dispatcher_id,
    ),
    request: {
      mode: 'managed',
      ...(input.identity.worktree.base_ref !== null
        ? { base_ref: input.identity.worktree.base_ref }
        : {}),
      ...(input.identity.worktree.branch !== null
        ? { branch: input.identity.worktree.branch }
        : {}),
      cleanup: input.identity.worktree.cleanup,
    },
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    holdCreationLock: true,
  });
  input.onPrepared?.(workspace);
  await assertManagedWorktreeAvailable({
    siblings: input.siblings,
    name: input.identity.name,
    worktree: workspace.worktree,
  });
  // Verify ownership and release the preparation lock BEFORE returning the
  // patch for `state.update(...)` so a lost/replaced lock or unlock failure
  // never persists `managed-active` against a foreign or still-locked checkout.
  await workspace.creationClaim?.commit();
  return {
    sourceCwd: workspace.sourceCwd,
    sourceRepo: workspace.sourceRepo,
    cwd: workspace.runtimeCwd,
    runtimeCwd: workspace.runtimeCwd,
    worktree: workspace.worktree,
  };
}

/**
 * Pick the reopen source directory while keeping `source_repo` as the
 * authoritative repository owner: a surviving `source_cwd` is used only when it
 * still belongs to the exact same Git repository; a missing directory falls
 * back to `source_repo`, whereas permission/I/O errors propagate loudly.
 */
async function resolveReopenSourceCwd(
  identity: Pick<AgentEntityIdentity, 'source_cwd' | 'source_repo'>,
  worktrees: WorktreeManager,
): Promise<string> {
  if (identity.source_repo === null) return identity.source_cwd;
  try {
    await stat(identity.source_cwd);
  } catch (error) {
    if (isNotFound(error)) return identity.source_repo;
    throw error;
  }
  const actualRepo = await worktrees.probeGitRoot(identity.source_cwd);
  if (actualRepo === null) return identity.source_repo;
  const [expectedCanonical, actualCanonical] = await Promise.all([
    realpath(identity.source_repo),
    realpath(actualRepo),
  ]);
  return actualCanonical === expectedCanonical
    ? identity.source_cwd
    : identity.source_repo;
}

/**
 * Undo a freshly prepared managed checkout on reopen if the identity commit
 * never landed (so `cleanup_state` remained `'deleted'`).
 */
export async function discardUnclaimedReopenCheckout(input: {
  currentIdentity: () => AgentEntityIdentity;
  workspace: TeamMateSharedWorkspace;
}): Promise<void> {
  if (!input.workspace.createdCheckout) return;
  if (input.currentIdentity().worktree.cleanup_state !== 'deleted') return;
  await input.workspace.creationClaim?.rollback();
}

/**
 * Refuse a managed worktree path another Agent in the same collection owns.
 *
 * `siblings` is the caller's actual collection-scoped occupancy
 * query, asked fresh for this one candidate path rather than handing over
 * every sibling's identity: an owner-root Agent (the dispatcher Agent, a
 * TeamLeader) has no sibling collection and never takes a managed worktree of
 * its own, so a null sibling owner means there is nothing to collide with.
 */
export async function assertManagedWorktreeAvailable(input: {
  siblings: Pick<AgentEntityCollectionStore, 'findManagedWorktreeOwner'> | null;
  name: string;
  worktree: AgentEntityIdentity['worktree'];
}): Promise<void> {
  if (input.worktree.mode !== 'managed' || input.siblings === null) {
    return;
  }
  const owner = await input.siblings.findManagedWorktreeOwner(
    input.worktree.path,
    input.name,
  );
  if (owner !== null) {
    throw new Error(
      `managed worktree path ${JSON.stringify(input.worktree.path)} is already ` +
        `owned by TeamMate ${JSON.stringify(owner)}`,
    );
  }
}

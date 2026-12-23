import {
  defaultWorkspaceEnabled,
  type DreamuxConfig,
} from '../../config/config.js';
import { ValidationError } from '../../platform/errors.js';
import type {
  SpawnTeamMateInput,
  TeamMateSharedWorkspace,
  TeamWorkspaceLoan,
} from '../agent/types.js';
import { ensureDispatcherWorkspace } from '../dispatcher-workspace.js';
import { reuseCwdWorktree, type WorktreeManager } from './manager.js';

/**
 * Resolve where a new TeamMate works.
 *
 * `team` is the Team directory a member borrows, or `null` for a Dispatcher
 * member. With no repository request a member runs in that borrowed directory
 * (a reuse-cwd loan the member can never reclaim) and a Dispatcher member gets
 * the dispatcher's default workspace. A managed request without a path takes
 * the owner's source: the Team's own source repository, branched from the Team
 * directory's current commit, or the dispatcher workspace.
 *
 * A managed result names a checkout that does not exist yet; the record that
 * stores it owns its creation.
 */
export async function resolveSpawnWorkspace(input: {
  config: DreamuxConfig;
  worktrees: WorktreeManager;
  dispatcherId: string;
  name: string;
  request: SpawnTeamMateInput;
  team: TeamWorkspaceLoan | null;
}): Promise<TeamMateSharedWorkspace> {
  const { request, team } = input;
  const cwd = request.cwd;
  if (cwd !== undefined && cwd.trim() === '') {
    throw new ValidationError("param 'repo.path' must be a non-empty string");
  }
  if (request.worktree === undefined && cwd === undefined) {
    if (team !== null) {
      return { ...team, worktree: reuseCwdWorktree(team.runtimeCwd) };
    }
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
  if (request.worktree?.mode !== 'managed') {
    return input.worktrees.prepare({
      dispatcherId: input.dispatcherId,
      teammateName: input.name,
      cwd: cwd ?? team?.runtimeCwd ?? (await dispatcherWorkspace(input)),
      request: request.worktree,
    });
  }
  let source = cwd;
  let worktree = request.worktree;
  if (source === undefined && team !== null) {
    if (team.sourceRepo === null) {
      throw new ValidationError(
        `a managed repo needs a Git repository, but this Team's directory is not in one: ${team.runtimeCwd}; pass repo.path`,
      );
    }
    source = team.sourceRepo;
    worktree = {
      ...worktree,
      base_ref:
        worktree.base_ref ??
        (await input.worktrees.headCommit(team.runtimeCwd)),
    };
  }
  const workspaceRoot = await dispatcherWorkspace(input);
  return input.worktrees.prepare({
    dispatcherId: input.dispatcherId,
    teammateName: input.name,
    cwd: source ?? workspaceRoot,
    dispatcherWorkspace: workspaceRoot,
    request: worktree,
  });
}

function dispatcherWorkspace(input: {
  config: DreamuxConfig;
  dispatcherId: string;
}): Promise<string> {
  return ensureDispatcherWorkspace(input.config, input.dispatcherId);
}

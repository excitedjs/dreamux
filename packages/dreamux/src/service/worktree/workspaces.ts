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
 * the owner's source repository or workspace. For a new branch in a Team,
 * resolve the base ref (default HEAD) in the Team directory.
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
  const workspaceRoot = await dispatcherWorkspace(input);
  const borrowed = cwd === undefined ? team : null;
  return input.worktrees.prepare({
    dispatcherId: input.dispatcherId,
    teammateName: input.name,
    cwd: cwd ?? borrowed?.sourceRepo ?? borrowed?.runtimeCwd ?? workspaceRoot,
    ...(borrowed !== null && { baseRefCwd: borrowed.runtimeCwd }),
    dispatcherWorkspace: workspaceRoot,
    request: request.worktree,
  });
}

function dispatcherWorkspace(input: {
  config: DreamuxConfig;
  dispatcherId: string;
}): Promise<string> {
  return ensureDispatcherWorkspace(input.config, input.dispatcherId);
}

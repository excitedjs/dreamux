/**
 * Plugin-facing hook construction and controlled member port for one Team.
 */
import type {
  DreamuxLogger,
  Team,
  TeamLeaderInputContext,
  TeamLeaderLaunchDraft,
  TeamPluginMemberCloseResult,
  TeamPluginMemberMessageInput,
  TeamPluginMemberSpawnInput,
  TeamPluginMemberSpawnResult,
  TeamPluginMemberSummary,
  TeamPluginMembersPort,
  TeamPluginRuntimeInfo,
  TeamPluginSubmissionResult,
} from '@excitedjs/dreamux-types';
import { AsyncSeriesHook } from 'tapable';

import { leaderInputTaps } from '../../plugin/hooks.js';
import { launchDraftTaps } from '../../plugin/launch-draft.js';
import type { AgentEntityRuntimeStatus } from '../agent/identity.js';
import type { TeammateCollection } from '../agent/index.js';
import type { SpawnTeamMateInput } from '../agent/types.js';
import { AGENT_PEER_REMINDER } from '../submission-sources.js';
import { repoWorktree } from '../worktree/repo-request.js';

export function createTeamPluginHooks(log: DreamuxLogger): Team['hooks'] {
  return Object.freeze({
    leaderLaunch: launchDraftTaps(
      new AsyncSeriesHook<[TeamLeaderLaunchDraft]>(['draft'], 'leaderLaunch'),
      log,
    ),
    leaderInput: leaderInputTaps(
      new AsyncSeriesHook<[TeamLeaderInputContext]>(['ctx'], 'leaderInput'),
      log,
    ),
  });
}

export function createTeamPluginMembersPort(
  teammateCollection: TeammateCollection,
): TeamPluginMembersPort {
  return Object.freeze({
    async list(): Promise<readonly TeamPluginMemberSummary[]> {
      const statuses = await teammateCollection.list();
      return statuses.map((row) =>
        toMemberSummary(row, teammateCollection.isMemberBusy(row.name)),
      );
    },
    async runtimes(): Promise<readonly TeamPluginRuntimeInfo[]> {
      const capabilities = await teammateCollection.getCapabilities();
      return capabilities.agent_runtimes;
    },
    async spawn(
      input: TeamPluginMemberSpawnInput,
    ): Promise<TeamPluginMemberSpawnResult> {
      const mapped = repoWorktree(input.repo ?? null);
      const spawnInput: SpawnTeamMateInput = {
        name: input.namePrefix,
        intent: input.intent,
        prompt: input.prompt,
        ...(input.agentRuntime !== undefined
          ? { agentRuntime: input.agentRuntime }
          : {}),
        ...(input.identity !== undefined ? { identity: input.identity } : {}),
        ...(mapped !== null
          ? {
              ...(mapped.cwd !== null ? { cwd: mapped.cwd } : {}),
              worktree: mapped.worktree,
            }
          : {}),
        ...(input.reminder !== undefined ? { reminder: input.reminder } : {}),
        ...(input.onCreated !== undefined
          ? { onCreated: input.onCreated }
          : {}),
      };
      const result = await teammateCollection.spawn(spawnInput);
      return {
        member: toMemberSummary(
          result.teammate,
          teammateCollection.isMemberBusy(result.teammate.name),
        ),
        status: result.status,
        ...(result.error !== undefined ? { error: result.error } : {}),
      };
    },
    async send(
      name: string,
      input: TeamPluginMemberMessageInput,
    ): Promise<TeamPluginSubmissionResult> {
      const result = await teammateCollection.send({
        name,
        prompt: input.text,
        ...(input.attrs !== undefined ? { attrs: input.attrs } : {}),
        ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
        ...(input.activeOnly !== undefined
          ? { activeOnly: input.activeOnly }
          : {}),
        reminder: AGENT_PEER_REMINDER,
      });
      return {
        status: result.status,
        ...(result.error !== undefined ? { error: result.error } : {}),
      };
    },
    async close(
      name: string,
      note: string,
    ): Promise<TeamPluginMemberCloseResult> {
      const closed = await teammateCollection.close({ name, note });
      return {
        worktree: {
          path: closed.teammate.repo.path,
          branch: closed.teammate.repo.branch,
          cleanupState: closed.teammate.repo.cleanup_state,
        },
      };
    },
  });
}

function toMemberSummary(
  row: AgentEntityRuntimeStatus,
  busy: boolean,
): TeamPluginMemberSummary {
  return {
    name: row.name,
    status: row.status,
    runtimeStatus: row.runtime_status,
    busy,
    agentRuntime: row.agent_runtime,
    intent: row.intent,
    workspacePath: row.repo.path,
    branch: row.repo.branch,
  };
}

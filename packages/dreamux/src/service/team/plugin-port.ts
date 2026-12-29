/**
 * Plugin-facing hook builders and controlled member/leader ports for
 * {@link TeamService}.
 */
import type {
  DreamuxLogger,
  Team,
  TeamLeaderInputContext,
  TeamLeaderLaunchDraft,
  TeamPluginMemberCloseResult,
  TeamPluginMemberSpawnInput,
  TeamPluginMemberSpawnResult,
  TeamPluginMemberSummary,
  TeamPluginMembersPort,
  TeamPluginMessageInput,
  TeamPluginRuntimeInfo,
  TeamPluginSubmissionResult,
} from '@excitedjs/dreamux-types';
import { AsyncSeriesHook } from 'tapable';

import {
  launchDraftTaps,
  leaderInputTaps,
  runLeaderInputHook,
} from '../../plugin/hooks.js';
import { toSubmissionResult } from '../agent/admission.js';
import type { AgentEntityRuntimeStatus } from '../agent/identity.js';
import type { TeammateCollection } from '../agent/index.js';
import type { TeammateServiceOptions } from '../agent/service-types.js';
import type { TeammateSubmitInput } from '../agent/submission.js';
import type { TurnAdmission } from '../agent/turn.js';
import type { SpawnTeamMateInput } from '../agent/types.js';
import {
  AGENT_PEER_REMINDER,
  AGENT_TASK_SOURCE,
} from '../submission-sources.js';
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

export async function prepareLeaderInputForPlugins(
  hooks: Team['hooks'],
  input: TeammateSubmitInput,
  buildRefreshOptions: () => Promise<Omit<
    TeammateServiceOptions,
    'role'
  > | null>,
): Promise<{
  input: TeammateSubmitInput;
  prepareLaunch?: () => Promise<Omit<TeammateServiceOptions, 'role'> | null>;
}> {
  const outcome = await runLeaderInputHook(hooks.leaderInput, {
    source: input.source,
    text: input.text,
  });
  const reminderParts = [
    ...(input.reminder !== undefined && input.reminder !== ''
      ? [input.reminder]
      : []),
    ...outcome.appendInstructions,
  ];
  const effectiveInput: TeammateSubmitInput =
    reminderParts.length > 0
      ? { ...input, reminder: reminderParts.join('\n\n') }
      : input;
  return outcome.refreshLaunch
    ? { input: effectiveInput, prepareLaunch: buildRefreshOptions }
    : { input: effectiveInput };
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
      const caps = await teammateCollection.getCapabilities();
      return caps.agent_runtimes;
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
        ...(input.reminder !== undefined ? { reminder: input.reminder } : {}),
        ...(input.onCreated !== undefined
          ? { onCreated: input.onCreated }
          : {}),
        ...(mapped !== null
          ? {
              ...(mapped.cwd !== null ? { cwd: mapped.cwd } : {}),
              worktree: mapped.worktree,
            }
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
      input: TeamPluginMessageInput,
    ): Promise<TeamPluginSubmissionResult> {
      const result = await teammateCollection.send({
        name,
        prompt: input.text,
        ...(input.intent !== undefined ? { intent: input.intent } : {}),
        ...(input.attrs !== undefined ? { attrs: input.attrs } : {}),
        ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
        ...(input.activeOnly !== undefined
          ? { activeOnly: input.activeOnly }
          : {}),
        reminder: input.reminder ?? AGENT_PEER_REMINDER,
      });
      return {
        status: result.status,
        ...(result.error !== undefined ? { error: result.error } : {}),
      };
    },
    async close(
      name: string,
      note: string,
      options?: { readonly ifIdle?: boolean },
    ): Promise<TeamPluginMemberCloseResult> {
      const closed = await teammateCollection.close({
        name,
        note,
        ...(options?.ifIdle !== undefined ? { ifIdle: options.ifIdle } : {}),
      });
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

export async function submitTeamLeaderFromPlugin(
  admit: <T>(task: () => Promise<T>) => Promise<T>,
  submitInput: (input: TeammateSubmitInput) => Promise<TurnAdmission>,
  input: TeamPluginMessageInput,
): Promise<TeamPluginSubmissionResult> {
  const admission = await admit(() =>
    submitInput({
      source: AGENT_TASK_SOURCE,
      text: input.text,
      reminder: input.reminder ?? AGENT_PEER_REMINDER,
      ...(input.intent !== undefined ? { intent: input.intent } : {}),
      ...(input.attrs !== undefined ? { attrs: input.attrs } : {}),
      ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
    }),
  );
  return toSubmissionResult(admission);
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

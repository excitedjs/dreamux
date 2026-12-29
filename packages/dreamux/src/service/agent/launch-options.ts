/**
 * Assembles one TeamMate's role-specific launch options by running
 * `teammateLaunch`, enforcing built-in MCP name reservations, and honoring
 * `suppressDefaultMemberChannel`.
 */
import type { TeammateLaunchDraft } from '@excitedjs/dreamux-types';
import type { AsyncSeriesHook } from 'tapable';

import type { WorkAdmission } from '../../platform/work-fence.js';
import { composeTeammateLaunchDraft } from '../../plugin/hooks.js';
import type { CompletionOwner } from '../completion-router/index.js';
import { pluginMcpDelegates } from '../mcp/plugin-delegates.js';
import type { AgentEntityIdentity } from './identity.js';
import { createTeamMateMcpDelegate } from './mcp.js';
import type { TeamMateMessagingOwner } from './member-mcp.js';
import { childAgentRuntimeId } from './runtime-id.js';
import type {
  CreateLockedTeammateOptions,
  TeammateAgentMcp,
  TeammateServiceOptions,
} from './service-types.js';
import { teammateSystemPromptOptions } from './system-prompt.js';

export async function buildTeammateServiceOptions(input: {
  identity: AgentEntityIdentity;
  teamScope: string | null;
  ordinary: boolean;
  options: CreateLockedTeammateOptions;
  teammateLaunch: AsyncSeriesHook<
    [TeammateLaunchDraft, Readonly<{ teamId: string | null; name: string }>]
  >;
  messagingOwner: TeamMateMessagingOwner;
  completionOwner: CompletionOwner;
  mcp: Pick<TeammateAgentMcp, 'leases' | 'adminSocketPath'>;
  fence: WorkAdmission;
}): Promise<Omit<TeammateServiceOptions, 'role'>> {
  const { identity, ordinary, options } = input;
  const draft = await composeTeammateLaunchDraft(
    input.teammateLaunch,
    identity.skill_sources,
    { teamId: input.teamScope, name: identity.name },
    { reservedMcpServerNames: ordinary ? ['teammate'] : [] },
  );
  const includeDefaultMemberChannel =
    ordinary && !draft.suppressDefaultMemberChannel;
  const systemPrompt = teammateSystemPromptOptions(
    identity,
    options.systemPromptAppend,
    draft.instructions,
    includeDefaultMemberChannel
      ? input.messagingOwner.memberOwner()
      : undefined,
  );
  const delegates = [
    ...(includeDefaultMemberChannel
      ? [
          createTeamMateMcpDelegate({
            kind: 'member',
            name: identity.name,
            owner: input.messagingOwner,
          }),
        ]
      : []),
    ...pluginMcpDelegates(draft.mcpServers, (operation) =>
      input.fence.admit(operation),
    ),
  ];
  return {
    runtimeId: childAgentRuntimeId(identity),
    loggerFields: { teammate: identity.name },
    skillSources: [...identity.skill_sources, ...draft.skillSources],
    outputSchema: options.outputSchema,
    ...(includeDefaultMemberChannel
      ? { nativeResultRecipient: input.completionOwner.completionRecipient() }
      : {}),
    ...(draft.suppressDefaultMemberChannel
      ? { suppressRequestedCompletion: true }
      : {}),
    ...(delegates.length > 0 ? { mcp: { ...input.mcp, delegates } } : {}),
    ...(systemPrompt ?? {}),
  };
}

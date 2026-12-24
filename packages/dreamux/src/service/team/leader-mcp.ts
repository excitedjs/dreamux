import type { TeamSummary } from '@excitedjs/dreamux-types';

import {
  mustNonBlankString,
  mustNonEmptyString,
} from '../../command/payload.js';
import { OBJECT } from '../../command/schema.js';
import { toSubmissionResult } from '../agent/admission.js';
import type { TurnAdmission } from '../agent/turn.js';
import {
  createToolRecordDelegate,
  submissionReceipt,
  type McpToolRecord,
} from '../mcp/projection.js';
import {
  DESTRUCTIVE_ANNOTATIONS,
  MUTATING_ANNOTATIONS,
  READ_ONLY_ANNOTATIONS,
  tool,
} from '../mcp/tool-metadata.js';
import type { McpServerDelegate } from '../mcp/types.js';
import { dissolveReceiptSchema } from './requests.js';
import type { TeamDissolveCommand, TeamDissolveReceipt } from './types.js';

const LEADER_DISPATCHER_RECEIPT_REMINDER =
  'This is an admission receipt, not a response or completion. A reply arrives only if the Dispatcher explicitly sends one.';

/** This Team owns access to its leader's status, upward messaging, and dissolve tools. */
interface LeaderTeamScope {
  admitLeaderTools<T>(operation: () => Promise<T>): Promise<T>;
  assertOpen(): void;
  status(): Promise<TeamSummary>;
  reportToDispatcher(prompt: string): Promise<TurnAdmission>;
  dissolve(input: TeamDissolveCommand): Promise<TeamDissolveReceipt>;
}

export function createLeaderTeamMcpDelegate(
  team: LeaderTeamScope,
): McpServerDelegate {
  return createToolRecordDelegate('team', leaderToolRecords(team));
}

function leaderToolRecords(team: LeaderTeamScope): McpToolRecord[] {
  return [
    {
      descriptor: tool(
        'status',
        "Read this Team's full status, including its intent, workspace, leader session ID and runtime state, member count, lifecycle and worktree_cleanup. A preparing checkout has yet to finish creation. The Team is bound to this tool; no Team name is needed. Use teammate.list for the member roster.",
        {},
        [],
        {
          title: 'Read this Team status',
          output: OBJECT,
          annotations: READ_ONLY_ANNOTATIONS,
        },
      ),
      execute: async () => ({
        structured: await team.admitLeaderTools(() => {
          team.assertOpen();
          return team.status();
        }),
      }),
    },
    {
      descriptor: tool(
        'report',
        "Send a peer report or message to this Team's owning Dispatcher when something crosses Team boundaries — a dependency on another Team, facts or coordination outside this Team, or a user decision unreachable in your own conversation (for the Dispatcher to relay). Do not use it for routine progress updates, as a shortcut around a user already talking to you directly, or to repeat the final response of a turn that is already settling a submitted Dispatcher request. The message text may be displayed on the Dispatcher's active conversation surface, so keep secrets and unrelated private context out of it. Idle input wakes the Dispatcher and busy input follows its runtime admission. " +
          LEADER_DISPATCHER_RECEIPT_REMINDER,
        {
          prompt: {
            type: 'string',
            minLength: 1,
            maxLength: 20000,
            description:
              "Message for this Team's owning Dispatcher. Always write the prompt in English.",
          },
        },
        ['prompt'],
        {
          title: "Report to this Team's Dispatcher",
          annotations: MUTATING_ANNOTATIONS,
        },
      ),
      execute: async (args) => {
        const prompt = mustNonEmptyString(args, 'prompt');
        const admission = await team.reportToDispatcher(prompt);
        return submissionReceipt(
          toSubmissionResult(admission),
          'Message submitted.\n\n' + LEADER_DISPATCHER_RECEIPT_REMINDER,
        );
      },
    },
    {
      descriptor: tool(
        'dissolve',
        "Call this only when the Team's work is complete. Your system prompt names the Team's workspace and its cleanup mode. Each managed worktree follows its own cleanup mode: under cleanup: delete-on-close Dreamux removes the Team's managed worktree and any members' remaining managed delete-on-close worktrees when the Team dissolves, so first check them for uncommitted, untracked, or unmerged work; if there is any, or you cannot tell, do not dissolve: report it and ask the user. Unfinished checkouts are discarded. Active checkouts with cleanup: keep and reused directories are never removed and never block dissolve, while any member's managed delete-on-close worktree is still checked and removed even if the Team itself uses cleanup: keep or a reused directory. A tracked-clean delete-on-close checkout does not preserve gitignored local files (such as .env or build outputs): removing the worktree deletes ignored files as disposable. Submit a dissolve of this descriptor-bound Team. It returns a receipt as soon as the request is accepted ({ status: submitted }) and never reports how the dissolve went: the Team's Workflow, TeamMates, and this TeamLeader are stopped behind that receipt, so expect this call to lose its response. note is required and records why the Team stopped. A non-forced request checks the Team's and any members' remaining managed delete-on-close worktrees before it accepts: uncommitted, untracked, or unmerged work in any of them is refused with the blocking targets and reasons, and the Team stays open and running. force: true only overrides delete-on-close removals blocked by uncommitted, untracked, or unmerged work, by discarding that work; under cleanup: keep the checkout and its changes are retained; never the branch, its commits, a reused directory, or the source repository; deleting them is a separate decision that is the user's.",
        {
          note: {
            type: 'string',
            minLength: 1,
            maxLength: 2000,
            pattern: '\\S',
            description: 'Why the Team stops; recorded on it.',
          },
          force: {
            type: 'boolean',
            description:
              "Only with the user's explicit confirmation in this conversation. " +
              'It only overrides a delete-on-close removal blocked by ' +
              'uncommitted, untracked, or unmerged work, by discarding that ' +
              'work; under cleanup: keep the checkout and its changes are ' +
              'retained; never the branch, its commits, a reused directory, or ' +
              'the source repository.',
          },
        },
        ['note'],
        {
          title: 'Dissolve this Team',
          output: dissolveReceiptSchema(),
          annotations: DESTRUCTIVE_ANNOTATIONS,
        },
      ),
      execute: async (args) => {
        const note = mustNonBlankString(args, 'note');
        const force = args['force'] === true;
        const dissolved = await team.admitLeaderTools(() =>
          team.dissolve({ note, force }),
        );
        return { structured: { status: dissolved.status } };
      },
    },
  ];
}

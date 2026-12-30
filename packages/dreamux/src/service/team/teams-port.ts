import type {
  AgentRuntimeInterruptOutcome,
  TeamCreateCommand,
  TeamLeaderInputOrigin,
  TeamSummary,
} from '@excitedjs/dreamux-types';

import type { AgentEntityLastQuery } from '../agent/identity.js';
import type { TeammateSubmitInput } from '../agent/submission.js';
import type { TurnAdmission } from '../agent/turn.js';
import type { SchedulerCommands } from '../scheduler/types.js';
import type {
  TeamDissolveCommand,
  TeamDissolveReceipt,
  TeamHistoryQuery,
  TeamHistoryResult,
  TeamLastResult,
  TeamListRow,
} from './types.js';

/**
 * The dispatcher-facing surface of the Team collection: every per-Team
 * operation an admin/MCP caller can reach, each already fenced by the
 * dispatcher's own admission gate internally — a caller never wraps a
 * `TeamsPort` call in its own admission check. `TeamCollection` implements
 * this directly, the same shape `SchedulerService` uses for
 * `SchedulerCommands`.
 *
 * `submitToLeader` and `createFromRequest` both take
 * `deliverCompletionToDispatcher` rather than a resolved `CompletionInitiator`:
 * a caller outside `team/` (a Command adapter, an MCP delegate) knows only
 * whether a Core-side initiator is waiting, never the dispatcher Agent itself,
 * so querying the completion owner stays inside the port's own
 * implementation.
 *
 * Adapters supply the trusted leader input origin outside the wire payload.
 * Direct Core submissions default to Dispatcher origin.
 */
export interface TeamsPort {
  submitToLeader(
    teamId: string,
    input: TeammateSubmitInput & {
      deliverCompletionToDispatcher: boolean;
      origin?: TeamLeaderInputOrigin;
    },
  ): Promise<TurnAdmission>;
  interruptLeader(teamId: string): Promise<AgentRuntimeInterruptOutcome>;
  dissolve(
    teamId: string,
    input: TeamDissolveCommand,
  ): Promise<TeamDissolveReceipt>;
  scheduler(teamId: string): Promise<SchedulerCommands>;
  history(input: TeamHistoryQuery): Promise<TeamHistoryResult>;
  summary(teamId: string): Promise<TeamSummary>;
  /**
   * Read one Team's TeamLeader's recent activity, a turn in progress included.
   * A cold read: it never builds the Team or starts a runtime.
   */
  last(teamId: string, query: AgentEntityLastQuery): Promise<TeamLastResult>;
  list(): Promise<TeamListRow[]>;
  createFromRequest(input: {
    requestId: string;
    payloadHash: string;
    /**
     * The caller's own wire-shaped request, unmodified: `TeamCollection` runs
     * it through the owning Dispatcher's `createTeam` hook and does its own
     * repo/skill-source translation, so a caller supplies no more than what it
     * validated from its own input.
     */
    command: TeamCreateCommand;
    initialInputOrigin?: TeamLeaderInputOrigin;
    deliverCompletionToDispatcher: boolean;
    /** Standing note for the leader's initial prompt, chosen by the caller boundary. */
    reminder?: string;
  }): Promise<TeamSummary>;
}

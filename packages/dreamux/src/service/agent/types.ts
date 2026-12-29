import type {
  AgentRuntimeProvider,
  AgentRuntimeSkillSource,
} from '@excitedjs/dreamux-types';

import type {
  AgentEntityCapabilities,
  AgentEntityCloseResult,
  AgentEntityHistoryQuery,
  AgentEntityHistoryResult,
  AgentEntityLastQuery,
  AgentEntityLastResult,
  AgentEntityRuntimeStatus,
  AgentEntitySendResult,
  AgentEntitySpawnResult,
  AgentEntityWorktreeIdentity,
} from './identity.js';
import type { TeamMateWorktreeRequest } from '../worktree/types.js';

export interface SpawnTeamMateInput {
  name: string;
  prompt: string;
  agentRuntime?: string | undefined;
  cwd?: string;
  worktree?: TeamMateWorktreeRequest;
  intent: string;
  identity?: string | undefined;
  /** Additional admin-supplied runtime skill roots; bundled role policy is separate. */
  skillSources?: readonly AgentRuntimeSkillSource[];
  /**
   * Standing note for the initial prompt, chosen by the caller boundary
   * (`dispatcher` vs `team_leader`). When omitted, falls back to the
   * collection's owning scope.
   */
  reminder?: string;
  /**
   * Optional hook invoked after concrete name allocation and identity creation,
   * and before `teammateLaunch` runs for this member's initial construction.
   */
  onCreated?: ((name: string) => void | Promise<void>) | undefined;
}

export interface SendTeamMateInput {
  name: string;
  prompt: string;
  intent?: string;
  /** Host-bound message provenance; never supplied through model arguments. */
  attrs?: Readonly<Record<string, string>>;
  /**
   * Standing note for this delivery, chosen by the caller that knows the
   * direction.
   *
   * One `send` serves every direction: an owner handing work down, a member
   * messaging its owner, a member messaging a peer, and an operator submitting
   * over `admin.sock`. Those carry different authority, so the note cannot be
   * decided here — this method only knows that a message is being delivered.
   */
  reminder?: string;
  /** Optional stable source id forwarded to Core's duplicate ledger. */
  sourceId?: string;
  /** When true, only delivers to a non-closed member (returns `stopped` for a closed record). */
  activeOnly?: boolean;
}

export interface CloseTeamMateInput {
  name: string;
  note: string;
  /** When true, refuses to close if the member currently has an active turn or start. */
  ifIdle?: boolean;
}

export interface TeamMateSharedWorkspace {
  sourceCwd: string;
  sourceRepo: string | null;
  runtimeCwd: string;
  /**
   * A managed worktree here says `deleted`: the checkout is created only after
   * the record that stores this fact exists, by that record's owner.
   */
  worktree: AgentEntityWorktreeIdentity;
}

/**
 * A Team's runtime directory, lent to an Agent that runs inside it.
 *
 * There is no worktree identity here on purpose. The Team's own record is the
 * single owner of the managed checkout it prepared and the single authority on
 * what happened to it; an Agent that merely runs in that directory records a
 * plain reuse-cwd workspace, so it can neither clean the Team's checkout on its
 * own close nor hold a second, drifting copy of the Team's cleanup state.
 */
export interface TeamWorkspaceLoan {
  sourceCwd: string;
  sourceRepo: string | null;
  runtimeCwd: string;
}

/**
 * The provider and config one running runtime generation was launched with. It
 * lives here, below the runtime generation that produces it and the activity
 * reader that consumes it, so neither has to import the other.
 */
export interface RunningLaunch {
  provider: AgentRuntimeProvider<unknown>;
  config: unknown;
}

/** The scoped operations exposed by either member collection. */
export interface TeammateOps {
  spawn(input: SpawnTeamMateInput): Promise<AgentEntitySpawnResult>;
  send(input: SendTeamMateInput): Promise<AgentEntitySendResult>;
  close(input: CloseTeamMateInput): Promise<AgentEntityCloseResult>;
  list(): Promise<AgentEntityRuntimeStatus[]>;
  status(name: string): Promise<AgentEntityRuntimeStatus>;
  history(
    input: Omit<AgentEntityHistoryQuery, 'teamId'>,
  ): Promise<AgentEntityHistoryResult>;
  last(
    name: string,
    query?: number | AgentEntityLastQuery,
  ): Promise<AgentEntityLastResult>;
  getCapabilities(): Promise<AgentEntityCapabilities>;
}

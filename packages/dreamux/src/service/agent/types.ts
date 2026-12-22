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
import type { PreparedWorktreeClaim } from '../worktree/rollback-claim.js';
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
}

export interface CloseTeamMateInput {
  name: string;
  note: string;
}

export interface TeamMateSharedWorkspace {
  sourceCwd: string;
  sourceRepo: string | null;
  runtimeCwd: string;
  worktree: AgentEntityWorktreeIdentity;
  /**
   * This preparation is what created the managed checkout.
   *
   * Whoever prepared it is the only one who may undo it: a checkout that was
   * already there belongs to whatever put it there, and an attempt that fails
   * must not reclaim it. The fact lives and dies with this in-memory result —
   * once the owning record exists, that record is the authority on the
   * checkout's fate, so persisting a second copy would only let the two drift.
   */
  createdCheckout: boolean;
  /**
   * Present when `prepare()` was called with `holdCreationLock: true` on a
   * newly created checkout: the caller calls `commit()` (verify + unlock) right
   * before durable identity persistence, or `rollback()` on failure.
   */
  creationClaim?: PreparedWorktreeClaim;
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

import type {
  CreateLockedTeammateOptions,
  LockedTeammate,
} from '../agent/service-types.js';
import type { SpawnTeamMateInput } from '../agent/types.js';
import type { WorkflowCompletionFact } from '../completion-router/index.js';

export type WorkflowCallerKind = 'dispatcher' | 'team_leader';

/** How a Workflow run materializes the locked TeamMate one of its agent
 * calls needs — the scoped `TeammateCollection` admits each construction
 * through its owner before allocating or building the TeamMate. */
export interface WorkflowTeammateFactory {
  createLocked(
    input: SpawnTeamMateInput,
    options?: CreateLockedTeammateOptions,
  ): Promise<LockedTeammate>;
}

export type WorkflowRunStatus = 'running' | 'completed' | 'failed' | 'stopped';

export type WorkflowTerminalStatus = Exclude<WorkflowRunStatus, 'running'>;

export type WorkflowAgentStatus = 'queued' | WorkflowRunStatus;

export interface WorkflowAgentRecord {
  index: number;
  name: string | null;
  label: string | null;
  phase: string | null;
  status: WorkflowAgentStatus;
  result: unknown | null;
  error: string | null;
  /** When the call was queued, not when it began running. */
  created_at: number;
  /**
   * When the call acquired a concurrency slot and began running. Null while
   * queued, for a call stopped before it ran, and on a record written before
   * agents carried it.
   */
  started_at: number | null;
  settled_at: number | null;
}

/** Durable, versioned read model for one workflow run. */
export interface WorkflowRunRecord {
  version: 1;
  run_id: string;
  dispatcher_id: string;
  team_id: string | null;
  caller_kind: WorkflowCallerKind;
  script_hash: string;
  /**
   * The `meta.name` / `meta.description` the submitted script declared, read
   * at submission before the record exists. Null on a record written before
   * runs carried them, and on a run whose script did not parse (its syntax
   * error is reported by the runner's compile, not at submission).
   */
  name: string | null;
  description: string | null;
  status: WorkflowRunStatus;
  max_concurrency: number;
  phase: string | null;
  last_log: string | null;
  agents: WorkflowAgentRecord[];
  result: unknown | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  ended_at: number | null;
}

export interface WorkflowRunInput {
  script?: string;
  scriptPath?: string;
  args?: unknown;
  max_concurrency?: number | undefined;
}

export interface WorkflowRunAccepted {
  run_id: string;
  /** The script's declared `meta.description`; null when it did not parse. */
  description: string | null;
}

export interface WorkflowStatusInput {
  run_id: string;
}

export interface WorkflowStopInput {
  run_id: string;
}

export interface WorkflowStopResult {
  run_id: string;
  status: WorkflowRunStatus;
}

export interface WorkflowListResult {
  runs: WorkflowRunRecord[];
}

/** How a terminal run's agents came out; every call has settled by then. */
export function tallyWorkflowAgents(
  agents: readonly WorkflowAgentRecord[],
): WorkflowCompletionFact['agents'] {
  const count = (status: WorkflowAgentStatus) =>
    agents.filter((agent) => agent.status === status).length;
  return {
    total: agents.length,
    completed: count('completed'),
    failed: count('failed'),
    stopped: count('stopped'),
  };
}

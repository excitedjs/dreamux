import type {
  AgentActivityRecord,
  AgentRuntimeSkillSource,
  AgentRuntimeStatus,
  TeamWorktreeCleanupState,
} from '@excitedjs/dreamux-types';
import { RuleViolation } from '@excitedjs/dreamux-utils';

export const TEAMMATE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * The fixed name of the dispatcher's own agent entity (issue #233 Phase 5).
 * Single source of truth: this module declares it, and
 * dispatcher-service/agent.ts's identity-ensure step (`DispatcherAgent.build()`)
 * is the only other importer.
 */
export const DISPATCHER_AGENT_NAME = 'dispatcher';

/**
 * Directory segments an agent (teammate or team) name MUST NOT take (issue
 * #233). With the symmetric layout each entity is a directory whose name is
 * the agent name, sitting beside the pre-#233 flat-layout leaves
 * (`identities/`, `records/`, `turns/`, `history/`, `sessions.jsonl`,
 * `ledger/`) an operator's `teammate/`/`team/` directory may still hold as
 * inert residue. Reserving those names keeps a real entity dir from
 * colliding with one of those leftovers. Matched case-insensitively so a
 * case-folding filesystem can't smuggle a collision.
 */
export const RESERVED_AGENT_NAME_SEGMENTS = new Set([
  'dispatcher',
  'identities',
  'records',
  'turns',
  'history',
  'sessions',
  'ledger',
]);

export function assertNotReservedAgentName(name: string): void {
  if (RESERVED_AGENT_NAME_SEGMENTS.has(name.toLowerCase())) {
    throw new RuleViolation(
      `name ${JSON.stringify(name)} is reserved by the dreamux state layout ` +
        `(issue #233); choose another. Reserved: ${[...RESERVED_AGENT_NAME_SEGMENTS].join(', ')}`,
    );
  }
}

export type AgentEntityIdentityStatus =
  'starting' | 'running' | 'degraded' | 'closed' | 'stopped';

/**
 * Role is deliberately NOT a persisted identity field and has no type here.
 *
 * Only four owners can materialize an Agent — `DispatcherService` (its own root
 * Agent), the dispatcher's `TeammateCollection`, a `TeamService` (its
 * TeamLeader), and that Team's `TeammateCollection` — and each already knows
 * which it is. Whoever needs a role for a prompt, a route, an assertion, or an
 * event supplies the runtime value `dispatcher` / `team_leader` / `teammate`
 * from that fact. A durable copy could disagree with the directory the record
 * actually lives in, and nothing could then say which one was true. Every
 * Team-scoped ordinary Agent is a TeamMate; there is no contained-member kind.
 */

export interface AgentEntityIdentity {
  version: 1;
  dispatcher_id: string;
  name: string;
  team_id: string | null;
  agent_runtime: string;
  /**
   * The provider's own prior session id, persisted verbatim and returned only
   * to the same provider. Opaque to Core: it is stored, compared for presence,
   * and handed back — never parsed, indexed, or branched on.
   */
  session_id: string | null;
  source_cwd: string;
  source_repo: string | null;
  cwd: string;
  runtime_cwd: string;
  worktree: AgentEntityWorktreeIdentity;
  intent: string | null;
  identity_prompt: string | null;
  /** Persisted admin-supplied sources only; bundled role sources stay owner-composed. */
  skill_sources: readonly AgentRuntimeSkillSource[];
  created_at: number;
  updated_at: number;
  status: AgentEntityIdentityStatus;
  last_error: string | null;
  closed_at: number | null;
  close_note: string | null;
}

export interface AgentEntityRepoView {
  mode: AgentEntityWorktreeIdentity['mode'];
  path: string;
  source_repo: string | null;
  branch: string | null;
  base_ref: string | null;
  cleanup: 'keep' | 'delete-on-close';
  cleanup_state: AgentEntityWorktreeCleanupState;
}

export interface AgentEntityRuntimeStatus {
  name: string;
  session_id: string | null;
  agent_runtime: string;
  created_at: number;
  /** Identity record update time, not last activity time or a liveness signal. */
  updated_at: number;
  repo: AgentEntityRepoView;
  intent: string | null;
  status: AgentEntityIdentityStatus;
  runtime_status: AgentRuntimeStatus | null;
  last_error: string | null;
  closed_at: number | null;
  close_note: string | null;
}

export type AgentEntityWorktreeCleanupState = TeamWorktreeCleanupState;

/** Team records and Agent identities persist the same worktree states. */
export function isWorktreeCleanupState(
  value: unknown,
): value is AgentEntityWorktreeCleanupState {
  return (
    value === 'not-managed' ||
    value === 'preparing' ||
    value === 'managed-active' ||
    value === 'cleanup-pending' ||
    value === 'kept' ||
    value === 'deleted' ||
    value === 'retained-dirty' ||
    value === 'retained-unmerged' ||
    value === 'retained-unique-commits' ||
    value === 'retained-error'
  );
}

export interface AgentEntityWorktreeIdentity {
  mode: 'reuse-cwd' | 'managed';
  slug: string | null;
  path: string;
  branch: string | null;
  base_ref: string | null;
  cleanup: 'keep' | 'delete-on-close';
  cleanup_state: AgentEntityWorktreeCleanupState;
  cleanup_error: string | null;
}

/** Managed records start `deleted` and enter `preparing` until activated. */
export function worktreeNeedsMaterialize(
  worktree: AgentEntityWorktreeIdentity,
): boolean {
  return (
    worktree.mode === 'managed' &&
    (worktree.cleanup_state === 'deleted' ||
      worktree.cleanup_state === 'preparing')
  );
}

/** Even a keep request must release a checkout that was never activated. */
export function hasWorktreeToReclaim({
  worktree,
}: AgentEntityIdentity): boolean {
  return (
    worktree.mode === 'managed' &&
    worktree.cleanup_state !== 'deleted' &&
    (worktree.cleanup === 'delete-on-close' ||
      worktree.cleanup_state === 'preparing')
  );
}

export interface AgentEntitySubmissionResult {
  status: 'submitted' | 'duplicate' | 'stopped' | 'failed' | 'ambiguous';
  error?: string;
}

export interface AgentEntitySpawnResult extends AgentEntitySubmissionResult {
  teammate: AgentEntityRuntimeStatus;
}

export interface AgentEntitySendResult extends AgentEntitySubmissionResult {
  teammate: AgentEntityRuntimeStatus;
}

export interface AgentEntityCloseResult {
  teammate: AgentEntityRuntimeStatus;
}

export interface AgentEntityHistoryQuery {
  teamId?: string;
  name?: string;
  status?: AgentEntityIdentityStatus;
  agentRuntime?: string;
  repo?: string;
  grep?: string;
  since?: number;
  until?: number;
  limit?: number;
  cursor?: string;
}

export interface AgentEntityResumeHint {
  tool: 'send';
  name: string;
}

export interface AgentEntityRecordRow {
  name: string;
  agent_runtime: string;
  source_repo: string | null;
  created_at: number;
  updated_at: number;
  status: AgentEntityIdentityStatus;
  runtime_status: AgentRuntimeStatus | null;
  intent: string | null;
  closed_at: number | null;
  close_note: string | null;
  close_note_preview: string | null;
  cleanup_state: AgentEntityWorktreeCleanupState;
  resume: AgentEntityResumeHint | null;
}

export interface AgentEntityHistoryResult {
  items: AgentEntityRecordRow[];
  next_cursor: string | null;
}

/**
 * One neutral activity fact projected for a `last` read. It mirrors the public
 * {@link AgentActivityRecord} in Core's snake_case read vocabulary; tool
 * arguments, tool results, and native record shapes never reach it.
 */
export type AgentEntityActivityRecord =
  | {
      kind: 'assistant_message';
      text: string;
      occurred_at: string | null;
      /** Provider-native turn ID, absent when the native log does not identify it. */
      turn_id?: string;
    }
  | {
      kind: 'tool';
      name: string;
      status: 'started' | 'completed' | 'failed';
      occurred_at: string | null;
      turn_id?: string;
    };

export interface AgentEntityLastQuery {
  limit?: number;
  cursor?: string;
  includeTools?: boolean | undefined;
}

export interface AgentEntityLastResult {
  teammate: AgentEntityRuntimeStatus;
  requested_records: number;
  returned_records: number;
  records: AgentEntityActivityRecord[];
  next_cursor: string | null;
  truncated: boolean;
  /** Canonical current-session transcript path, not all ancestor lineage files. */
  transcript_path: string | null;
}

/** One configured runtime and its operator-authored selection metadata. */
export interface AgentEntityRuntimeCapability {
  id: string;
  description?: string;
  tags?: readonly string[];
}

export interface AgentEntityCapabilities {
  agent_runtimes: AgentEntityRuntimeCapability[];
}

/**
 * Validate an agent entity name (dispatcher, teammate, team leader, or team
 * member). The neutral name used by the Agent entity stores and shared
 * runtime holder; teammate-facing request/types may keep a `TeamMate*`
 * wrapper or alias on top.
 */
export function validateAgentEntityName(name: string): string {
  if (!TEAMMATE_NAME_PATTERN.test(name)) {
    throw new RuleViolation(
      'Agent entity name must be 1-64 ASCII letters, digits, dots, underscores, ' +
        `or dashes, starting with a letter or digit: ${name}`,
    );
  }
  assertNotReservedAgentName(name);
  return name;
}

export function requireLifecycleText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

export function optionalLifecycleText(
  value: unknown,
  label: string,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new Error(`${label} must be a non-empty string`);
  }
  return trimmed;
}

export function runtimeStatusToIdentityStatus(
  status: AgentRuntimeStatus,
): AgentEntityIdentityStatus {
  switch (status) {
    case 'ready':
      return 'running';
    case 'starting':
      return 'starting';
    case 'degraded':
      return 'degraded';
    case 'stopping':
    case 'stopped':
      return 'stopped';
    case 'declared':
      return 'stopped';
  }
}

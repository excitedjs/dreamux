import type {
  JsonSchema,
  TeamCreateRepoRequest,
} from '@excitedjs/dreamux-types';
import { isPlainObject } from '@excitedjs/dreamux-utils';
import { validateJsonSchema } from '../../command/validate.js';
import type { SpawnTeamMateInput } from '../agent/types.js';
import {
  REPO_REQUEST_SCHEMA,
  repoRequest,
  repoWorktree,
} from '../worktree/repo-request.js';

export interface WorkflowAgentOptions {
  label?: string;
  phase?: string;
  /** Carried verbatim to the runtime; the child sends it as JSON. */
  schema?: JsonSchema;
  agentType?: string;
  intent?: string;
  identity?: string;
  /** Shorthand for `repo: { mode: 'managed' }`. Mutually exclusive with `repo`. */
  isolation?: 'worktree';
  /** Canonical repository/worktree policy, symmetric with `teammate.spawn`. */
  repo?: TeamCreateRepoRequest;
}

export interface WorkflowRunStartMessage {
  type: 'run_start';
  script: string;
  args: unknown;
}

export interface WorkflowAgentResultMessage {
  type: 'agent_result';
  index: number;
  result?: unknown;
  error?: string | undefined;
}

export interface WorkflowAbortMessage {
  type: 'abort';
}

export type WorkflowRunnerParentMessage =
  WorkflowRunStartMessage | WorkflowAgentResultMessage | WorkflowAbortMessage;

export interface WorkflowAgentStartMessage {
  type: 'agent_start';
  index: number;
  prompt: string;
  options: WorkflowAgentOptions;
}

export interface WorkflowEmitMessage {
  type: 'emit';
  kind: 'phase' | 'log';
  message: string;
}

export type WorkflowRunResultMessage =
  | {
      type: 'run_result';
      status: 'completed';
      result?: unknown;
    }
  | {
      type: 'run_result';
      status: 'failed';
      error: string;
    };

export type WorkflowRunnerChildMessage =
  WorkflowAgentStartMessage | WorkflowEmitMessage | WorkflowRunResultMessage;

export function normalizeAgentOptions(
  options: WorkflowAgentOptions,
): WorkflowAgentOptions {
  const normalized: WorkflowAgentOptions = {};
  for (const key of [
    'label',
    'phase',
    'agentType',
    'intent',
    'identity',
  ] as const) {
    const value = options[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') {
      throw new Error(`workflow agent option ${key} must be a string`);
    }
    normalized[key] = value;
  }
  if (options.schema !== undefined) {
    if (!isPlainObject(options.schema)) {
      throw new Error('workflow agent option schema must be an object');
    }
    normalized.schema = options.schema;
  }
  if (options.isolation !== undefined && options.repo !== undefined) {
    throw new Error(
      'workflow agent options isolation and repo cannot both be set',
    );
  }
  if (options.isolation !== undefined) {
    if (options.isolation !== 'worktree') {
      throw new Error("workflow agent option isolation must be 'worktree'");
    }
    normalized.repo = { mode: 'managed' };
  } else if (options.repo !== undefined) {
    validateJsonSchema(options.repo, REPO_REQUEST_SCHEMA);
    const parsed = repoRequest({ repo: options.repo }, 'repo');
    if (parsed !== null) normalized.repo = parsed;
  }
  return normalized;
}

/** Project normalized workflow agent options onto the TeamMate spawn input. */
export function workflowAgentSpawnInput(input: {
  runId: string;
  index: number;
  prompt: string;
  options: WorkflowAgentOptions;
}): SpawnTeamMateInput {
  const { runId, index, prompt, options } = input;
  const label =
    options.label !== undefined && options.label.trim() !== ''
      ? options.label
      : null;
  const requestedRepo = repoWorktree(options.repo ?? null);
  return {
    name: label ?? `workflow-${runId}-${index + 1}`,
    prompt,
    intent: options.intent ?? `Workflow ${runId} agent ${index + 1}`,
    agentRuntime: options.agentType,
    identity: options.identity,
    ...(requestedRepo?.cwd != null ? { cwd: requestedRepo.cwd } : {}),
    ...(requestedRepo !== null ? { worktree: requestedRepo.worktree } : {}),
  };
}

/** The child decoder: validates a message the parent process receives from
 * the forked child. */
export function isWorkflowRunnerChildMessage(
  message: unknown,
): message is WorkflowRunnerChildMessage {
  if (!isPlainObject(message) || typeof message.type !== 'string') return false;
  switch (message.type) {
    case 'agent_start':
      return (
        Number.isSafeInteger(message.index) &&
        typeof message.prompt === 'string' &&
        isPlainObject(message.options)
      );
    case 'emit':
      return (
        (message.kind === 'phase' || message.kind === 'log') &&
        typeof message.message === 'string'
      );
    case 'run_result':
      return (
        message.status === 'completed' ||
        (message.status === 'failed' && typeof message.error === 'string')
      );
    default:
      return false;
  }
}

/** The parent decoder: validates a message the child process receives from
 * the parent. */
export function parseParentMessage(
  value: unknown,
): WorkflowRunnerParentMessage | null {
  if (!isPlainObject(value) || typeof value.type !== 'string') return null;

  if (value.type === 'run_start' && typeof value.script === 'string') {
    return {
      type: 'run_start',
      script: value.script,
      args: value.args,
    };
  }
  if (
    value.type === 'agent_result' &&
    Number.isSafeInteger(value.index) &&
    (value.error === undefined || typeof value.error === 'string')
  ) {
    return {
      type: 'agent_result',
      index: value.index as number,
      result: value.result,
      error: value.error,
    };
  }
  if (value.type === 'abort') return { type: 'abort' };
  return null;
}

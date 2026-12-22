import type {
  AgentRuntimeSubmissionInput,
  JsonSchema,
} from '@excitedjs/dreamux-types';

export const UNAGENT_PROTOCOL_VERSION = 1;

/**
 * Exact tool names of unAgent's multi-agent and detached background-task
 * coordination family (shipped in unAgent 0.2.0). These are kernel-bounded
 * orchestration primitives (depth/concurrency caps) and never execute OS
 * commands themselves; the child agents they spawn still go through the
 * regular approval policy for shell/file/network tools.
 */
export const UNAGENT_AGENT_TOOL_NAMES: readonly string[] = [
  'subagent',
  'start_agent',
  'agent_send',
  'agent_close',
  'background_tasks',
  'background_task_output',
  'background_task_kill',
];

/**
 * Maps Dreamux's neutral submission trigger to unAgent's delivery mode
 * (mirrors the Pi provider): a human speaker (or an unlabeled submission)
 * outranks the running work and steers it; scheduled/completion/agent-task/
 * system news waits for the next turn (`followUp`).
 */
export const deliveryForTrigger = (
  trigger: AgentRuntimeSubmissionInput['trigger'],
): 'steer' | 'followUp' =>
  trigger === undefined || trigger === 'user' ? 'steer' : 'followUp';

export interface UnagentSystemPromptOption {
  readonly replace?: string;
  readonly append?: readonly string[];
}

export interface UnagentMcpServerOption {
  readonly name: string;
  readonly config: {
    readonly type: 'stdio';
    readonly command: string;
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
  };
}

export type UnagentHostModelOption =
  | string
  | {
      readonly provider: string;
      readonly model: string;
    };

export interface UnagentSessionHostOptions {
  readonly systemPrompt?: UnagentSystemPromptOption;
  readonly mcpServers?: readonly UnagentMcpServerOption[];
  readonly skillDirs?: readonly string[];
  /** Optional launch model override (`string` choice name or `{ provider, model }`). */
  readonly model?: UnagentHostModelOption;
  /** Optional launch reasoning effort override. */
  readonly reasoningEffort?: string;
  /** Session-bound JSON Schema for the final assistant output (issue #5). */
  readonly outputSchema?: JsonSchema;
  /** Extra read-only roots (e.g. downloaded attachment caches). */
  readonly allowedReadRoots?: readonly string[];
  /** Session approval posture; allow-all mirrors Claude skip-permissions. */
  readonly approval?: { readonly mode: 'ask' | 'read-only' | 'allow-all' };
}

export interface UnagentInitializeResult {
  readonly protocolVersion: number;
  readonly capabilities: readonly string[];
  readonly setupRequired: boolean;
  readonly serverVersion: string | null;
}

export interface UnagentAttachResult {
  readonly sessionId: string;
  readonly lastSeq: number;
  readonly state: 'idle' | 'running';
  readonly contextLimit: number | null;
  readonly events: readonly unknown[];
}

export function serializeHostOptions(
  host?: UnagentSessionHostOptions,
): Record<string, unknown> {
  if (host === undefined) return {};
  return {
    ...(host.systemPrompt !== undefined
      ? { systemPrompt: host.systemPrompt }
      : {}),
    ...(host.mcpServers !== undefined && host.mcpServers.length > 0
      ? { mcpServers: host.mcpServers }
      : {}),
    ...(host.skillDirs !== undefined && host.skillDirs.length > 0
      ? { skillDirs: host.skillDirs }
      : {}),
    ...(host.outputSchema !== undefined
      ? { outputSchema: host.outputSchema }
      : {}),
    ...(host.model !== undefined ? { model: host.model } : {}),
    ...(host.reasoningEffort !== undefined
      ? { reasoningEffort: host.reasoningEffort }
      : {}),
    ...(host.allowedReadRoots !== undefined && host.allowedReadRoots.length > 0
      ? { allowedReadRoots: host.allowedReadRoots }
      : {}),
    ...(host.approval !== undefined ? { approval: host.approval } : {}),
  };
}

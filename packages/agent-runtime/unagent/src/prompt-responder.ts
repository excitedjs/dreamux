import type { DreamuxLogger } from '@excitedjs/dreamux-types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface PromptResponderDeps {
  readonly request: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly autoApproveToolNames: readonly string[];
  readonly autoApproveToolPrefixes: readonly string[];
  readonly logger: DreamuxLogger;
}

/**
 * Answers unattended approval and user-input prompts. Parent prompts arrive on
 * session.event; child/subagent prompts arrive on agent.event and MUST be
 * answered with the child session id or the inbox rejects the response.
 */
export class PromptResponder {
  constructor(private readonly deps: PromptResponderDeps) {}

  /** Handle an agent.event notification; only prompt events are acted on. */
  handleAgentEvent(params: unknown, rootSessionId: string | null): void {
    if (!isRecord(params) || rootSessionId === null) return;
    if (params['sessionId'] !== rootSessionId) return;
    const subagent = params['subagent'];
    const event = params['event'];
    if (!isRecord(subagent) || !isRecord(event)) return;
    const childSessionId = subagent['sessionId'];
    if (typeof childSessionId !== 'string' || childSessionId === '') return;
    const type = event['type'];
    if (type === 'approval/requested') {
      this.handleApproval(event, childSessionId);
    } else if (type === 'user-input/requested') {
      this.handleUserInput(event, childSessionId);
    }
  }

  handleApproval(
    event: Record<string, unknown>,
    targetSessionId: string | null,
  ): void {
    if (targetSessionId === null) return;
    const requestId = event['requestId'];
    const toolName = event['name'];
    if (typeof requestId !== 'string' || typeof toolName !== 'string') return;

    const allowed =
      this.deps.autoApproveToolNames.includes(toolName) ||
      this.deps.autoApproveToolPrefixes.some((prefix) =>
        toolName.startsWith(prefix),
      );
    const decision = allowed ? 'allow' : 'deny';
    void this.deps
      .request('approval.respond', {
        sessionId: targetSessionId,
        requestId,
        decision,
        scope: 'once',
      })
      .catch((error: unknown) => {
        const code =
          typeof error === 'object' && error !== null && 'kind' in error
            ? (error as { kind?: unknown }).kind
            : null;
        if (code === 'approval_not_pending') return;
        this.deps.logger.warn(
          { error, requestId, toolName, decision },
          'failed answering unAgent approval/requested',
        );
      });
  }

  handleUserInput(
    event: Record<string, unknown>,
    targetSessionId: string | null,
  ): void {
    if (targetSessionId === null) return;
    const requestId = event['requestId'];
    if (typeof requestId !== 'string') return;
    void this.deps
      .request('userInput.respond', {
        sessionId: targetSessionId,
        requestId,
        decision: { outcome: 'cancelled', reason: 'unavailable' },
      })
      .catch((error: unknown) => {
        this.deps.logger.warn(
          { error, requestId },
          'failed cancelling unAgent user-input/requested',
        );
      });
  }
}

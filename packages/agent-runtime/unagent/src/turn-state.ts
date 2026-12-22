import type { RuntimeSubmissionSettlement } from '@excitedjs/dreamux-types';

import { extractUnagentAssistantText } from './activity-live.js';

export interface PendingSubmission {
  settle: (settlement: RuntimeSubmissionSettlement) => void;
}

export interface ActiveTurn {
  readonly turnId: string;
  readonly inputIds: Set<string>;
  readonly submissions: PendingSubmission[];
  lastAssistantText: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringIds(value: unknown): Set<string> {
  const ids = new Set<string>();
  if (Array.isArray(value)) {
    for (const id of value) {
      if (typeof id === 'string' && id !== '') ids.add(id);
    }
  }
  return ids;
}

/**
 * Rebuild the active-turn bookkeeping from a session.create/resume replay
 * without re-emitting activity or answering prompts: the returned events are
 * history (and are covered by lastSeenSeq). A crash-restarted turn is reported
 * state:'running' but emits no fresh turn/started, so without this a follow-up
 * steer would never bind or settle. Snapshot mode may omit the turn/started
 * event entirely; callers pass state:'running' to get a placeholder slot.
 */
export function restoreActiveTurn(
  events: readonly unknown[],
  state: 'idle' | 'running',
): ActiveTurn | null {
  let active: ActiveTurn | null = null;
  for (const raw of events) {
    if (!isRecord(raw)) continue;
    const type = raw['type'];
    if (type === 'turn/started') {
      active = {
        turnId: typeof raw['turnId'] === 'string' ? raw['turnId'] : 'turn',
        inputIds: stringIds(raw['inputIds']),
        submissions: [],
        lastAssistantText: null,
      };
    } else if (type === 'turn/steered' && active !== null) {
      for (const id of stringIds(raw['inputIds'])) active.inputIds.add(id);
    } else if (
      type === 'model/message' &&
      raw['partial'] !== true &&
      active !== null
    ) {
      const text = extractUnagentAssistantText(raw['message']);
      if (text !== null) active.lastAssistantText = text;
    } else if (type === 'turn/completed') {
      active = null;
    }
  }
  if (state === 'idle') return null;
  if (active === null) {
    active = {
      turnId: 'resumed',
      inputIds: new Set<string>(),
      submissions: [],
      lastAssistantText: null,
    };
  }
  return active;
}

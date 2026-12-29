import type {
  TeammateInputNotice,
  TeammateRole,
} from '@excitedjs/dreamux-types';

import { resolveCompletionBody } from '@excitedjs/dreamux-utils';

import type {
  PreparedCompletionDelivery,
  PreparedCompletionFact,
  WorkflowCompletionFact,
} from '../completion-router/index.js';

export function completionInputNotice(
  completion: PreparedCompletionFact,
): TeammateInputNotice {
  return completion.kind === 'teammate'
    ? { kind: 'teammate_completion', producer: completion.source }
    : { kind: 'workflow_completion' };
}

export function unsupportedPreparedCompletion(
  reason: string,
): PreparedCompletionDelivery {
  return Object.freeze({
    submit: async () => ({ status: 'unsupported' as const, reason }),
  });
}

/**
 * The submission seam carries text only, so a pushed completion reaches the
 * model as an ordinary user turn distinguished only by its envelope tag; the
 * body therefore says in words that the host sent it.
 */
const NOTIFICATION_SENTENCE =
  'This is an automated notification from Dreamux, not a message from the user.';

export async function buildCompletionTurnText(
  completion: PreparedCompletionFact,
  spillDir: string,
): Promise<string> {
  if (completion.kind === 'workflow') return workflowNotification(completion);

  const { role, source, status } = completion;
  const head = `${teammateStatusLine(role, source, status)} ${NOTIFICATION_SENTENCE}`;
  const body = await resolveCompletionBody(completion, spillDir);
  return body.kind === 'inline'
    ? `${head} Output below:\n\n${body.text}`
    : `${head} The output is too long, so the full result was saved to a file:\n\n${body.path}`;
}

/**
 * Word the completion notice by the producing Agent's actual role: a
 * Dispatcher's own Agent and a Team's leader are not TeamMates, so a fixed
 * "TeamMate" noun misdescribes their completion to the recipient.
 */
function teammateStatusLine(
  role: TeammateRole,
  source: string,
  status: PreparedCompletionFact['status'],
): string {
  const { subject, possessive } = roleSubject(role, source);
  switch (status) {
    case 'completed':
      return `${subject} completed a turn.`;
    case 'failed':
      return `${possessive} turn failed.`;
    case 'stopped':
      return `${possessive} turn was stopped.`;
  }
}

function roleSubject(
  role: TeammateRole,
  source: string,
): { subject: string; possessive: string } {
  switch (role) {
    case 'dispatcher':
      return {
        subject: 'The Dispatcher agent',
        possessive: "The Dispatcher agent's",
      };
    case 'team_leader':
      return {
        subject: `Team leader ${source}`,
        possessive: `Team leader ${source}'s`,
      };
    case 'teammate':
      return {
        subject: `TeamMate ${source}`,
        possessive: `TeamMate ${source}'s`,
      };
  }
}

function workflowNotification({
  runId,
  status,
  description,
  error,
  agents: { total, completed, failed, stopped },
  durationMs,
  recordPath,
  journalPath,
}: WorkflowCompletionFact): string {
  const counts = `${total} agents: ${completed} completed, ${failed} failed, ${stopped} stopped`;
  const detail = error === null ? '' : ` — ${errorHeadline(error)}`;
  return [
    NOTIFICATION_SENTENCE,
    '',
    '<workflow-notification>',
    `<task-id>${runId}</task-id>`,
    `<status>${status} in ${formatDuration(durationMs)} — ${counts}${detail}</status>`,
    `<summary>Dynamic workflow "${description ?? runId}" ${status}</summary>`,
    `<output-file>${recordPath}</output-file>`,
    `<diagnostics>record.json also holds each agent's status, result and error. If the result is unexpected, read the journal before diagnosing — its phase/log timeline and one {"kind":"result"} line per settled agent: ${journalPath}</diagnostics>`,
    '</workflow-notification>',
  ].join('\n');
}

/** Longest run error, in characters, the notification carries inline. */
const ERROR_HEADLINE_MAX = 300;

/**
 * A script may throw any message, e.g. `JSON.stringify(results)`, and this
 * push no longer passes through the completion spill. Keep the error's first
 * line, capped; the full text stays in record.json.
 */
function errorHeadline(error: string): string {
  const firstLine = error.split(/\r\n|\r|\n/, 1)[0]!;
  const headline = firstLine.slice(0, ERROR_HEADLINE_MAX);
  return headline === error
    ? error
    : `${headline}… (full error in record.json)`;
}

/** Whole minutes, or whole seconds under one minute: a glance, not a timer. */
function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
}

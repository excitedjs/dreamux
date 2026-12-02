import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type {
  PreparedCompletionFact,
  WorkflowCompletionFact,
} from '../src/service/completion-router/index.js';
import { buildCompletionTurnText } from '../src/service/agent/completion-renderer.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

// An independent literal of the pushed sentence (ruling R14 in
// `.agents/tasks/mcp/refine-model-facing-surfaces/requirement.md`),
// deliberately not imported from the renderer, so a wording change in source
// has to be made here knowingly too.
const NOTIFICATION =
  'This is an automated notification from Dreamux, not a message from the user.';

describe('buildCompletionTurnText', () => {
  it.each([
    ['completed', 'TeamMate worker completed a turn.'],
    ['failed', "TeamMate worker's turn failed."],
    ['stopped', "TeamMate worker's turn was stopped."],
  ] as const)('preserves teammate %s wording', async (status, line) => {
    const text = await buildCompletionTurnText(
      teammateCompletion(status, 'result'),
      temporarySpillDir(),
    );

    expect(text).toBe(`${line} ${NOTIFICATION} Output below:\n\nresult`);
  });

  it.each([
    ['failed', "TeamMate worker's turn failed."],
    ['stopped', "TeamMate worker's turn was stopped."],
  ] as const)(
    'renders a %s completion with a null result (no native text) as an empty inline body',
    async (status, line) => {
      // turn-recording.ts always builds a failed/stopped PreparedCompletionFact
      // with `result: null` — there was no native result to carry. This must
      // stay inline (never spilled) and never crash on the missing text.
      const text = await buildCompletionTurnText(
        teammateCompletion(status, null),
        temporarySpillDir(),
      );

      expect(text).toBe(`${line} ${NOTIFICATION} Output below:\n\n`);
    },
  );

  it.each([
    {
      status: 'completed',
      description: 'Gather reports',
      error: null,
      durationMs: 125_000,
      statusLine:
        'completed in 2m — 4 agents: 3 completed, 1 failed, 0 stopped',
      summary: 'Dynamic workflow "Gather reports" completed',
    },
    {
      status: 'failed',
      description: 'Gather reports',
      error: 'Runner disconnected',
      durationMs: 44_600,
      statusLine:
        'failed in 45s — 4 agents: 3 completed, 1 failed, 0 stopped — Runner disconnected',
      summary: 'Dynamic workflow "Gather reports" failed',
    },
    {
      status: 'stopped',
      description: null,
      error: null,
      durationMs: 200,
      statusLine: 'stopped in 0s — 4 agents: 3 completed, 1 failed, 0 stopped',
      summary: 'Dynamic workflow "run-report-1" stopped',
    },
  ] as const)(
    'renders workflow $status as tagged facts',
    async ({ status, description, error, durationMs, statusLine, summary }) => {
      const text = await buildCompletionTurnText(
        workflowCompletion({ status, description, error, durationMs }),
        temporarySpillDir(),
      );

      expect(text).toBe(`${NOTIFICATION}

<workflow-notification>
<task-id>run-report-1</task-id>
<status>${statusLine}</status>
<summary>${summary}</summary>
<output-file>/workflow/run-report-1/record.json</output-file>
<diagnostics>record.json also holds each agent's status, result and error. If the result is unexpected, read the journal before diagnosing — its phase/log timeline and one {"kind":"result"} line per settled agent: /workflow/run-report-1/journal.jsonl</diagnostics>
</workflow-notification>`);
    },
  );

  it('keeps workflow facts in the notification without writing a spill file', async () => {
    const spillDir = temporarySpillDir();
    const description = 'x'.repeat(32_001);
    const text = await buildCompletionTurnText(
      workflowCompletion({ description }),
      spillDir,
    );

    expect(text).toContain(
      `<summary>Dynamic workflow "${description}" completed</summary>`,
    );
    expect(existsSync(spillDir)).toBe(false);
  });

  it.each([
    {
      what: 'a multi-line error',
      error: 'script failed: boom\n    at step (script.js:3:9)',
      shown: 'script failed: boom… (full error in record.json)',
    },
    {
      what: 'an over-long one-line error',
      error: `script failed: ${'r'.repeat(400)}`,
      shown: `script failed: ${'r'.repeat(285)}… (full error in record.json)`,
    },
    {
      what: 'a short one-line error',
      error: 'script failed: boom',
      shown: 'script failed: boom',
    },
  ])(
    'carries the first line of $what inline, at most 300 characters',
    async ({ error, shown }) => {
      const text = await buildCompletionTurnText(
        workflowCompletion({ status: 'failed', error }),
        temporarySpillDir(),
      );

      expect(text).toContain(
        `<status>failed in 1m — 4 agents: 3 completed, 1 failed, 0 stopped — ${shown}</status>`,
      );
    },
  );
});

function teammateCompletion(
  status: PreparedCompletionFact['status'],
  result: string | null,
): PreparedCompletionFact {
  return {
    kind: 'teammate',
    role: 'teammate',
    source: 'worker',
    status,
    result,
  };
}

function workflowCompletion(
  overrides: Partial<
    Pick<
      WorkflowCompletionFact,
      'status' | 'description' | 'error' | 'durationMs'
    >
  >,
): WorkflowCompletionFact {
  return {
    kind: 'workflow',
    source: 'workflow',
    runId: 'run-report-1',
    status: 'completed',
    description: null,
    error: null,
    agents: { total: 4, completed: 3, failed: 1, stopped: 0 },
    durationMs: 60_000,
    recordPath: '/workflow/run-report-1/record.json',
    journalPath: '/workflow/run-report-1/journal.jsonl',
    ...overrides,
  };
}

function temporarySpillDir(): string {
  const root = mkdtempSync(join(tmpdir(), 'dreamux-completion-renderer-'));
  roots.push(root);
  return join(root, 'spill');
}

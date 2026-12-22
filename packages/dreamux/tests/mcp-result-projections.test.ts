/**
 * The model-facing result projections of the TeamMate server and the Workflow
 * tools it carries.
 *
 * These tests drive the real delegate with the real command-level fixture, so
 * what they assert is exactly what `mcp.toolcall` publishes. The transport's
 * structured/content split is covered separately in
 * `mcp-protocol-conformance.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest';

import { quoteModelValue } from '@excitedjs/dreamux-utils';
import { createTeamMateMcpDelegate } from '../src/service/agent/mcp.js';
import type { TeamMateMessagingOwner } from '../src/service/agent/member-mcp.js';
import {
  TEAMMATE_DISPATCH_SUCCESS_REMINDER,
  WORKFLOW_RUN_SUCCESS_REMINDER,
} from '../src/service/mcp/dispatch-reminders.js';
import type {
  AgentEntityCapabilities,
  AgentEntityLastResult,
  AgentEntityRecordRow,
  AgentEntityRuntimeStatus,
} from '../src/service/agent/identity.js';
import type { WorkflowRunRecord } from '../src/service/workflow-service/types.js';
import { workflowRunJournalPath } from '../src/platform/paths.js';
import { dispatcherFixture } from './helpers/real-dispatcher.js';

const REPO: AgentEntityRuntimeStatus['repo'] = {
  mode: 'reuse-cwd',
  path: '/workspace/mate-1',
  source_repo: '/repo',
  branch: 'main',
  base_ref: null,
  cleanup: 'keep',
  cleanup_state: 'not-managed',
};

function teammateStatus(
  overrides: Partial<AgentEntityRuntimeStatus> = {},
): AgentEntityRuntimeStatus {
  return {
    name: 'mate-1',
    session_id: 'session-1',
    agent_runtime: 'controlled',
    created_at: 1,
    updated_at: 2,
    repo: REPO,
    intent: 'review',
    status: 'running',
    runtime_status: 'ready',
    last_error: null,
    closed_at: null,
    close_note: null,
    ...overrides,
  };
}

function recordRow(
  overrides: Partial<AgentEntityRecordRow> = {},
): AgentEntityRecordRow {
  return {
    name: 'mate-1',
    agent_runtime: 'controlled',
    source_repo: '/repo',
    created_at: 1,
    updated_at: 2,
    status: 'closed',
    runtime_status: null,
    intent: 'review',
    closed_at: 3,
    close_note: 'review finished',
    close_note_preview: 'review finished',
    cleanup_state: 'not-managed',
    resume: { tool: 'send', name: 'mate-1' },
    ...overrides,
  };
}

function workflowRecord(
  overrides: Partial<WorkflowRunRecord> = {},
): WorkflowRunRecord {
  return {
    version: 1,
    run_id: 'wf-1',
    dispatcher_id: 'test',
    team_id: null,
    caller_kind: 'dispatcher',
    script_hash: 'hash',
    name: 'build-all',
    description: 'Build every package',
    status: 'running',
    max_concurrency: 2,
    phase: 'build',
    last_log: 'built 3 of 5',
    agents: [
      {
        index: 0,
        name: 'agent-0',
        label: 'finder',
        phase: 'build',
        status: 'running',
        result: null,
        error: null,
        created_at: 1,
        started_at: 2,
        settled_at: null,
      },
    ],
    result: null,
    error: null,
    created_at: 1,
    updated_at: 2,
    ended_at: null,
    ...overrides,
  };
}

function dispatcherDelegate(
  host: Awaited<ReturnType<typeof dispatcherFixture>>['host'],
) {
  return createTeamMateMcpDelegate({ kind: 'dispatcher', dispatcher: host });
}

function leaderDelegate(
  host: Awaited<ReturnType<typeof dispatcherFixture>>['host'],
) {
  return createTeamMateMcpDelegate({
    kind: 'team_leader',
    team: {
      teammates: host.teammates,
      workflows: host.workflows,
      admitLeaderTools: async <T>(operation: () => Promise<T>) => operation(),
    },
  });
}

function memberDelegate() {
  const owner = {
    teammates: {
      send: vi.fn(async () => ({ status: 'submitted' as const })),
      list: vi.fn(async () => []),
    },
    memberOwner: () => ({
      name: 'owner-1',
      role: 'dispatcher',
      status: 'running',
    }),
    submitInput: vi.fn(),
  } as unknown as TeamMateMessagingOwner;
  return {
    owner,
    delegate: createTeamMateMcpDelegate({
      kind: 'member',
      name: 'mate-1',
      owner,
    }),
  };
}

describe('get_capabilities projection', () => {
  it('publishes the configured catalog without a second normalization', async () => {
    const f = await dispatcherFixture();
    const capabilities: AgentEntityCapabilities = {
      agent_runtimes: [
        {
          id: 'codex-a',
          description: 'Fast read-only exploration',
          tags: ['explorer', 'fast'],
        },
        { id: 'claude-b', description: '' },
        { id: 'plain' },
      ],
    };
    vi.spyOn(f.host.teammates, 'getCapabilities').mockResolvedValue(
      capabilities,
    );

    const result = await dispatcherDelegate(f.host).call({
      name: 'get_capabilities',
      arguments: {},
    });

    expect(result).toEqual({
      ok: true,
      structured: {
        agent_runtimes: [
          {
            id: 'codex-a',
            description: 'Fast read-only exploration',
            tags: ['explorer', 'fast'],
          },
          { id: 'claude-b', description: '' },
          { id: 'plain' },
        ],
      },
    });
  });
});

describe.each(['dispatcher', 'team_leader'] as const)(
  '%s spawn receipt',
  (kind) => {
    it('projects the receipt and scopes repo by caller', async () => {
      const f = await dispatcherFixture();
      const spawn = vi
        .spyOn(f.host.teammates, 'spawn')
        .mockResolvedValue({ status: 'submitted', teammate: teammateStatus() });
      const delegate =
        kind === 'dispatcher'
          ? dispatcherDelegate(f.host)
          : leaderDelegate(f.host);

      const result = await delegate.call({
        name: 'spawn',
        arguments: { name_prefix: 'mate', prompt: 'go', intent: 'review' },
      });

      expect(spawn).toHaveBeenCalled();
      expect(result).toMatchObject({
        ok: true,
        structured: {
          name: 'mate-1',
          status: 'submitted',
          ...(kind === 'dispatcher'
            ? { repo: { path: '/workspace/mate-1', branch: 'main' } }
            : {}),
        },
        text:
          kind === 'dispatcher'
            ? 'Started TeamMate "mate-1" in "/workspace/mate-1" on branch "main".\n\n' +
              TEAMMATE_DISPATCH_SUCCESS_REMINDER
            : 'Started TeamMate "mate-1".\n\n' +
              TEAMMATE_DISPATCH_SUCCESS_REMINDER,
      });
      if (kind === 'team_leader') {
        expect(result).not.toMatchObject({
          structured: expect.objectContaining({ repo: expect.anything() }),
        });
      }
    });
  },
);

it('includes repo path and branch in TeamLeader spawn receipt when repo is requested', async () => {
  const f = await dispatcherFixture();
  const managedRepo: AgentEntityRuntimeStatus['repo'] = {
    mode: 'managed',
    path: '/workspace/.workspace/worktree/repo/mate-1',
    source_repo: '/repo',
    branch: 'dreamux/mate-1',
    base_ref: 'abc123',
    cleanup: 'delete-on-close',
    cleanup_state: 'managed-active',
  };
  const spawn = vi.spyOn(f.host.teammates, 'spawn').mockResolvedValue({
    status: 'submitted',
    teammate: teammateStatus({ repo: managedRepo }),
  });

  const result = await leaderDelegate(f.host).call({
    name: 'spawn',
    arguments: {
      name_prefix: 'mate',
      prompt: 'go',
      intent: 'isolated work',
      repo: { mode: 'managed' },
    },
  });

  expect(spawn).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'mate',
      worktree: {
        mode: 'managed',
        base_ref: undefined,
        branch: undefined,
        cleanup: undefined,
      },
    }),
  );
  expect(result).toEqual({
    ok: true,
    structured: {
      name: 'mate-1',
      status: 'submitted',
      repo: {
        path: managedRepo.path,
        branch: managedRepo.branch,
      },
    },
    text:
      `Started TeamMate "mate-1" in ${quoteModelValue(managedRepo.path)} on branch ${quoteModelValue(managedRepo.branch!)}.\n\n` +
      TEAMMATE_DISPATCH_SUCCESS_REMINDER,
  });
});

it.each([
  {
    path: '/workspace/[link](target)`code`<tag>',
    branch: 'feature/`code`(target)',
    location:
      '"/workspace/\\[link\\]\\(target\\)\\`code\\`\\<tag\\>" on branch "feature/\\`code\\`\\(target\\)"',
  },
  {
    path: '/workspace/www.example.com/~~old~~&amp;',
    branch: 'feature/example.com',
    location:
      '"/workspace/www\\.example\\.com/\\~\\~old\\~\\~\\&amp;" on branch "feature/example\\.com"',
  },
])(
  'quotes a Dispatcher workspace $path and branch without changing their values',
  async ({ path, branch, location }) => {
    const f = await dispatcherFixture();
    const repo = {
      ...REPO,
      path,
      branch,
    };
    vi.spyOn(f.host.teammates, 'spawn').mockResolvedValue({
      status: 'submitted',
      teammate: teammateStatus({ repo }),
    });
    const result = await dispatcherDelegate(f.host).call({
      name: 'spawn',
      arguments: { name_prefix: 'mate', prompt: 'go', intent: 'review' },
    });
    expect(result).toEqual({
      ok: true,
      structured: {
        name: 'mate-1',
        status: 'submitted',
        repo: { path: repo.path, branch: repo.branch },
      },
      text:
        `Started TeamMate "mate-1" in ${location}.\n\n` +
        TEAMMATE_DISPATCH_SUCCESS_REMINDER,
    });
  },
);

describe('owner send receipt', () => {
  it('projects submit status and failure reason', async () => {
    const f = await dispatcherFixture();
    vi.spyOn(f.host.teammates, 'send').mockResolvedValue({
      status: 'failed',
      error: 'runtime refused the turn',
      teammate: teammateStatus(),
    });

    const result = await dispatcherDelegate(f.host).call({
      name: 'send',
      arguments: { name: 'mate-1', prompt: 'continue' },
    });

    expect(result).toEqual({
      ok: true,
      structured: { status: 'failed', error: 'runtime refused the turn' },
    });
  });

  it('speaks the dispatch reminder for a submitted turn', async () => {
    const f = await dispatcherFixture();
    vi.spyOn(f.host.teammates, 'send').mockResolvedValue({
      status: 'submitted',
      teammate: teammateStatus(),
    });

    const result = await dispatcherDelegate(f.host).call({
      name: 'send',
      arguments: { name: 'mate-1', prompt: 'continue' },
    });

    expect(result).toEqual({
      ok: true,
      structured: { status: 'submitted' },
      text: TEAMMATE_DISPATCH_SUCCESS_REMINDER,
    });
  });
});

describe('member send receipt', () => {
  it('drops the name echo but keeps the member reminder', async () => {
    const { owner, delegate } = memberDelegate();

    const result = await delegate.call({
      name: 'send',
      arguments: { name: 'peer-1', prompt: 'hello' },
    });

    expect(owner.teammates.send).toHaveBeenCalled();
    expect(result).toEqual({
      ok: true,
      structured: { status: 'submitted' },
      text:
        'Message submitted.\n\n' +
        'This is an admission receipt, not a response or completion. ' +
        'A reply arrives only if the recipient explicitly sends one. ' +
        "The recipient's applicable turn results are reported to its owner.",
    });
  });
});

describe('close projection', () => {
  it('keeps status and cleanup outcome', async () => {
    const f = await dispatcherFixture();
    vi.spyOn(f.host.teammates, 'close').mockResolvedValue({
      teammate: teammateStatus({
        status: 'closed',
        repo: { ...REPO, cleanup_state: 'retained-dirty' },
      }),
    });

    const result = await dispatcherDelegate(f.host).call({
      name: 'close',
      arguments: { name: 'mate-1', note: 'review finished' },
    });

    expect(result).toEqual({
      ok: true,
      structured: {
        status: 'closed',
        repo: { path: '/workspace/mate-1', cleanup_state: 'retained-dirty' },
      },
    });
  });
});

describe('list projection', () => {
  it('keeps only roster scan fields', async () => {
    const f = await dispatcherFixture();
    vi.spyOn(f.host.teammates, 'list').mockResolvedValue([
      teammateStatus(),
      teammateStatus({ name: 'mate-2', status: 'closed', intent: null }),
    ]);

    const result = await dispatcherDelegate(f.host).call({
      name: 'list',
      arguments: { status: 'all' },
    });

    expect(result).toEqual({
      ok: true,
      structured: {
        total: 2,
        next_cursor: null,
        teammates: [
          {
            name: 'mate-1',
            status: 'running',
            agent_runtime: 'controlled',
            intent: 'review',
          },
          {
            name: 'mate-2',
            status: 'closed',
            agent_runtime: 'controlled',
            intent: null,
          },
        ],
      },
    });
  });
});

describe('history projection', () => {
  it('keeps the recovery row and pagination', async () => {
    const f = await dispatcherFixture();
    vi.spyOn(f.host.teammates, 'history').mockResolvedValue({
      items: [recordRow()],
      next_cursor: 'cursor-2',
    });

    const result = await dispatcherDelegate(f.host).call({
      name: 'history',
      arguments: {},
    });

    expect(result).toEqual({
      ok: true,
      structured: {
        items: [
          {
            name: 'mate-1',
            status: 'closed',
            agent_runtime: 'controlled',
            intent: 'review',
            source_repo: '/repo',
            updated_at: 2,
            close_note_preview: 'review finished',
          },
        ],
        next_cursor: 'cursor-2',
      },
    });
  });
});

describe('last projection', () => {
  it('keeps activity and pagination, and leaves the status to `status`', async () => {
    const f = await dispatcherFixture();
    const observation: AgentEntityLastResult = {
      teammate: teammateStatus({
        status: 'closed',
        runtime_status: null,
        last_error: 'runtime exited',
      }),
      requested_records: 20,
      returned_records: 1,
      records: [
        {
          kind: 'assistant_message',
          text: 'done',
          occurred_at: null,
          turn_id: 'turn-1',
        },
      ],
      next_cursor: 'cursor-3',
      truncated: true,
      transcript_path: '/logs/session.jsonl',
    };
    vi.spyOn(f.host.teammates, 'last').mockResolvedValue(observation);

    const result = await dispatcherDelegate(f.host).call({
      name: 'last',
      arguments: { name: 'mate-1', limit: 20 },
    });

    expect(result).toEqual({
      ok: true,
      structured: {
        records: [
          {
            kind: 'assistant_message',
            text: 'done',
            occurred_at: null,
            turn_id: 'turn-1',
          },
        ],
        next_cursor: 'cursor-3',
        truncated: true,
        transcript_path: '/logs/session.jsonl',
      },
    });
  });
});

describe('workflow projections', () => {
  it('keeps run_id, the description and the reminder for workflow_run', async () => {
    const f = await dispatcherFixture();
    vi.spyOn(f.host.workflows, 'run').mockResolvedValue({
      run_id: 'wf-1',
      description: 'Review the auth module',
    });

    const result = await dispatcherDelegate(f.host).call({
      name: 'workflow_run',
      arguments: { script: 'return null;' },
    });

    expect(result).toEqual({
      ok: true,
      structured: { run_id: 'wf-1', description: 'Review the auth module' },
      text:
        'Started workflow run "wf-1" — "Review the auth module".\n\n' +
        WORKFLOW_RUN_SUCCESS_REMINDER,
    });
  });

  it('keeps only the resulting status for workflow_stop', async () => {
    const f = await dispatcherFixture();
    vi.spyOn(f.host.workflows, 'stop').mockResolvedValue({
      run_id: 'wf-1',
      status: 'stopped',
    });

    const result = await dispatcherDelegate(f.host).call({
      name: 'workflow_stop',
      arguments: { run_id: 'wf-1' },
    });

    expect(result).toEqual({
      ok: true,
      structured: { status: 'stopped' },
    });
  });

  it('keeps only identification fields and the description in list rows', async () => {
    const f = await dispatcherFixture();
    vi.spyOn(f.host.workflows, 'list').mockResolvedValue({
      runs: [workflowRecord()],
    });

    const result = await dispatcherDelegate(f.host).call({
      name: 'workflow_list',
      arguments: {},
    });

    expect(result).toEqual({
      ok: true,
      structured: {
        runs: [
          {
            run_id: 'wf-1',
            description: 'Build every package',
            status: 'running',
            phase: 'build',
            created_at: 1,
          },
        ],
      },
    });
  });

  it('projects the status overview without result payloads', async () => {
    const f = await dispatcherFixture();
    vi.spyOn(f.host.workflows, 'status').mockResolvedValue(workflowRecord());

    const result = await dispatcherDelegate(f.host).call({
      name: 'workflow_status',
      arguments: { run_id: 'wf-1' },
    });

    expect(result).toEqual({
      ok: true,
      structured: {
        run_id: 'wf-1',
        status: 'running',
        description: 'Build every package',
        phase: 'build',
        last_log: 'built 3 of 5',
        error: null,
        created_at: 1,
        updated_at: 2,
        ended_at: null,
        journal_path: workflowRunJournalPath({
          dispatcherId: 'test',
          teamId: null,
          runId: 'wf-1',
        }),
        phases: [
          {
            phase: 'build',
            total: 1,
            queued: 0,
            running: 1,
            completed: 0,
            failed: 0,
            stopped: 0,
          },
        ],
        failed_agents: [],
      },
    });
  });
});

describe('text-capable tool descriptors', () => {
  it('omits output schema from text-capable tools', async () => {
    const f = await dispatcherFixture();
    const { delegate: member } = memberDelegate();
    const tools = [
      ...dispatcherDelegate(f.host).describe().tools,
      ...member.describe().tools,
    ] as { name: string; outputSchema?: unknown }[];

    for (const name of ['spawn', 'send', 'workflow_run']) {
      const matches = tools.filter((candidate) => candidate.name === name);
      expect(matches).toHaveLength(name === 'send' ? 2 : 1);
      for (const tool of matches)
        expect(tool).not.toHaveProperty('outputSchema');
    }
    const capabilitiesTool = tools.find(
      (candidate) => candidate.name === 'get_capabilities',
    );
    expect(capabilitiesTool).toHaveProperty('outputSchema');
    const closeTool = tools.find((candidate) => candidate.name === 'close');
    expect(closeTool).toHaveProperty('outputSchema');
  });
});

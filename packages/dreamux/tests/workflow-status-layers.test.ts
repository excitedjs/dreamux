/**
 * `workflow_status` discloses a run one layer at a time: the overview, then one
 * phase's agents, then one agent's execution process through the owner's
 * `last` tool. No layer inlines a run or agent result; the run result is read
 * from `output_file` once the run has ended.
 *
 * The projections are driven through the real TeamMate delegate with the real
 * command-level fixture, and once through the real MCP transport, so explicit
 * `phase: null` and the declared output schema are exercised exactly as a
 * model reaches them.
 */
import type { JsonSchema } from '@excitedjs/dreamux-types';
import { describe, expect, it, vi } from 'vitest';

import { validateJsonSchema } from '../src/command/validate.js';
import { runMcpServer } from '../src/mcp/server.js';
import {
  workflowRunJournalPath,
  workflowRunRecordPath,
} from '../src/platform/paths.js';
import { TeammateCollection } from '../src/service/agent/index.js';
import { createTeamMateMcpDelegate } from '../src/service/agent/mcp.js';
import { validateMcpToolCatalog } from '../src/service/mcp/catalog.js';
import type {
  WorkflowAgentRecord,
  WorkflowRunRecord,
} from '../src/service/workflow-service/types.js';
import {
  callTool,
  connectMcpClient,
  listedTools,
} from './helpers/mcp-client.js';
import { dispatcherFixture } from './helpers/real-dispatcher.js';

const RUN_RESULT = 'RUN-RESULT-SENTINEL';
const AGENT_RESULT = 'AGENT-RESULT-SENTINEL';

function agent(
  overrides: Partial<WorkflowAgentRecord> & Pick<WorkflowAgentRecord, 'index'>,
): WorkflowAgentRecord {
  return {
    name: `wf-agent-${overrides.index}`,
    label: null,
    phase: null,
    status: 'completed',
    result: null,
    error: null,
    created_at: 10,
    started_at: 11,
    settled_at: 12,
    ...overrides,
  };
}

/**
 * A run mid-flight with every agent status, three phases in first-seen order
 * (unphased first), results on the completed agents, and one failed agent that
 * was never created (no name).
 */
function runningRecord(
  overrides: Partial<WorkflowRunRecord> = {},
): WorkflowRunRecord {
  return {
    version: 1,
    run_id: 'wf-1',
    dispatcher_id: 'test',
    team_id: null,
    caller_kind: 'dispatcher',
    script_hash: 'hash',
    name: 'review-change',
    description: 'Review the change from three angles',
    status: 'running',
    max_concurrency: 2,
    phase: 'review',
    last_log: 'reviewing 1 of 2',
    agents: [
      agent({
        index: 0,
        label: 'scout',
        result: { note: `${AGENT_RESULT}-0` },
      }),
      agent({
        index: 1,
        phase: 'build',
        result: { note: `${AGENT_RESULT}-1` },
      }),
      agent({
        index: 2,
        phase: 'build',
        status: 'failed',
        error: 'runtime exited',
      }),
      agent({
        index: 3,
        phase: 'build',
        status: 'running',
        started_at: 30,
        settled_at: null,
      }),
      agent({
        index: 4,
        name: null,
        phase: 'review',
        status: 'queued',
        started_at: null,
        settled_at: null,
      }),
      agent({ index: 5, status: 'stopped', started_at: null }),
      agent({
        index: 6,
        name: null,
        phase: 'review',
        status: 'failed',
        started_at: null,
        error: 'unknown agentType',
      }),
    ],
    result: null,
    error: null,
    created_at: 1,
    updated_at: 40,
    ended_at: null,
    ...overrides,
  };
}

/** The same run after it ended, carrying a run result. */
function terminalRecord(
  status: 'completed' | 'failed' | 'stopped',
): WorkflowRunRecord {
  const running = runningRecord();
  return {
    ...running,
    status,
    phase: 'review',
    agents: running.agents.map((entry) =>
      entry.status === 'running' || entry.status === 'queued'
        ? { ...entry, status: 'stopped', settled_at: 50 }
        : entry,
    ),
    result: status === 'completed' ? { report: RUN_RESULT } : null,
    error: status === 'failed' ? 'script threw' : null,
    updated_at: 50,
    ended_at: 50,
  };
}

const RUN_PATH = { dispatcherId: 'test', teamId: null, runId: 'wf-1' };

async function statusFixture(record: WorkflowRunRecord) {
  const f = await dispatcherFixture();
  vi.spyOn(f.host.workflows, 'status').mockResolvedValue(record);
  const delegate = createTeamMateMcpDelegate({
    kind: 'dispatcher',
    dispatcher: f.host,
  });
  const descriptor = (
    delegate.describe().tools as { name: string; outputSchema?: unknown }[]
  ).find((entry) => entry.name === 'workflow_status');
  const outputSchema = descriptor?.outputSchema as JsonSchema;
  const read = async (args: Record<string, unknown>) => {
    const result = await delegate.call({
      name: 'workflow_status',
      arguments: { run_id: 'wf-1', ...args },
    });
    if (!result.ok) throw new Error(result.message);
    return result.structured as Record<string, unknown>;
  };
  return { f, delegate, outputSchema, read };
}

const RUNNING_HEADER = {
  run_id: 'wf-1',
  status: 'running',
  description: 'Review the change from three angles',
  phase: 'review',
  last_log: 'reviewing 1 of 2',
  error: null,
  created_at: 1,
  updated_at: 40,
  ended_at: null,
};

describe('workflow_status layer 1: overview', () => {
  it('returns the run header, per-phase counts in first-seen order and the failed agents, with no result payloads', async () => {
    const { read } = await statusFixture(runningRecord());

    const overview = await read({});

    expect(overview).toEqual({
      ...RUNNING_HEADER,
      journal_path: workflowRunJournalPath(RUN_PATH),
      phases: [
        {
          phase: null,
          total: 2,
          queued: 0,
          running: 0,
          completed: 1,
          failed: 0,
          stopped: 1,
        },
        {
          phase: 'build',
          total: 3,
          queued: 0,
          running: 1,
          completed: 1,
          failed: 1,
          stopped: 0,
        },
        {
          phase: 'review',
          total: 2,
          queued: 1,
          running: 0,
          completed: 0,
          failed: 1,
          stopped: 0,
        },
      ],
      failed_agents: [
        {
          index: 2,
          name: 'wf-agent-2',
          phase: 'build',
          error: 'runtime exited',
        },
        { index: 6, name: null, phase: 'review', error: 'unknown agentType' },
      ],
    });
    expect(JSON.stringify(overview)).not.toContain(AGENT_RESULT);
  });

  it('has phase counts that each add up and together sum to the agent total', async () => {
    const record = runningRecord();
    const { read } = await statusFixture(record);

    const { phases } = (await read({})) as {
      phases: Record<string, number>[];
    };

    for (const counts of phases) {
      expect(
        counts['queued']! +
          counts['running']! +
          counts['completed']! +
          counts['failed']! +
          counts['stopped']!,
      ).toBe(counts['total']);
    }
    expect(phases.reduce((sum, counts) => sum + counts['total']!, 0)).toBe(
      record.agents.length,
    );
  });

  it('names output_file only once the run has ended, and inlines no run result', async () => {
    const running = await (await statusFixture(runningRecord())).read({});
    expect(running).not.toHaveProperty('output_file');

    for (const status of ['completed', 'failed', 'stopped'] as const) {
      const { read } = await statusFixture(terminalRecord(status));
      const overview = await read({});
      expect(overview).toMatchObject({
        status,
        ended_at: 50,
        journal_path: workflowRunJournalPath(RUN_PATH),
        output_file: workflowRunRecordPath(RUN_PATH),
      });
      expect(overview).not.toHaveProperty('result');
      expect(JSON.stringify(overview)).not.toContain(RUN_RESULT);
      expect(JSON.stringify(overview)).not.toContain(AGENT_RESULT);
    }
  });

  it('reads a record written before runs carried a description', async () => {
    const { read } = await statusFixture(
      runningRecord({ name: null, description: null }),
    );

    expect(await read({})).toMatchObject({ description: null });
  });
});

describe('workflow_status layer 2: one phase', () => {
  it("lists only that phase's agents with timing and error, and no result payloads", async () => {
    const { read } = await statusFixture(runningRecord());

    const build = await read({ phase: 'build' });

    expect(build).toEqual({
      run_id: RUNNING_HEADER.run_id,
      status: RUNNING_HEADER.status,
      phase: 'build',
      agents: [
        {
          index: 1,
          name: 'wf-agent-1',
          label: null,
          status: 'completed',
          started_at: 11,
          settled_at: 12,
          error: null,
        },
        {
          index: 2,
          name: 'wf-agent-2',
          label: null,
          status: 'failed',
          started_at: 11,
          settled_at: 12,
          error: 'runtime exited',
        },
        {
          index: 3,
          name: 'wf-agent-3',
          label: null,
          status: 'running',
          started_at: 30,
          settled_at: null,
          error: null,
        },
      ],
    });
    expect(JSON.stringify(build)).not.toContain(AGENT_RESULT);
  });

  it('selects the unphased agents with explicit null, distinct from an omitted phase', async () => {
    const { read } = await statusFixture(runningRecord());

    const unphased = await read({ phase: null });

    expect(unphased).not.toHaveProperty('phases');
    expect(unphased).not.toHaveProperty('failed_agents');
    expect(
      (unphased['agents'] as { index: number }[]).map(({ index }) => index),
    ).toEqual([0, 5]);
    expect(await read({})).not.toHaveProperty('agents');
  });

  it('answers an unknown phase with an empty agent list', async () => {
    const { read } = await statusFixture(runningRecord());

    expect(await read({ phase: 'deploy' })).toMatchObject({ agents: [] });
  });

  it('reads an agent written before agents carried started_at as null', async () => {
    const legacy = runningRecord();
    legacy.agents = [agent({ index: 0, phase: 'build', started_at: null })];
    const { read } = await statusFixture(legacy);

    expect(await read({ phase: 'build' })).toMatchObject({
      agents: [{ index: 0, started_at: null }],
    });
  });
});

describe('workflow_status output schema', () => {
  it('accepts both layers, running and terminal, and refuses a result field', async () => {
    for (const record of [runningRecord(), terminalRecord('completed')]) {
      const { read, outputSchema } = await statusFixture(record);
      const overview = await read({});
      const phase = await read({ phase: 'build' });
      const unphased = await read({ phase: null });
      for (const layer of [overview, phase, unphased]) {
        expect(() => validateJsonSchema(layer, outputSchema)).not.toThrow();
      }
      expect(() =>
        validateJsonSchema({ ...overview, result: null }, outputSchema),
      ).toThrow(/unknown property 'result'/);
      const agents = phase['agents'] as Record<string, unknown>[];
      expect(() =>
        validateJsonSchema(
          { ...phase, agents: [{ ...agents[0], result: null }] },
          outputSchema,
        ),
      ).toThrow(/unknown property 'result'/);
    }
  });

  it('carries explicit phase null and both layers through the real MCP transport', async () => {
    const { delegate } = await statusFixture(runningRecord());
    const [tool] = validateMcpToolCatalog(
      delegate
        .describe()
        .tools.filter(
          (entry) => (entry as { name: string }).name === 'workflow_status',
        ),
      'workflow status test',
    );
    const connection = await connectMcpClient((transport) =>
      runMcpServer({
        identity: { name: 'workflow-status-test', version: '1.0.0' },
        tools: [
          {
            ...tool!,
            handler: async (args) => {
              const result = await delegate.call({
                name: 'workflow_status',
                arguments: args,
              });
              if (!result.ok) throw new Error(result.message);
              return {
                structured: result.structured as Record<string, unknown>,
              };
            },
          },
        ],
        transport,
        log: () => {},
      }),
    );
    try {
      // Listing first lets the client hold the advertised output schema it
      // checks each structured result against.
      const [advertised] = await listedTools(connection.client);
      expect(advertised!.outputSchema).toBeDefined();
      const overview = await callTool(connection.client, 'workflow_status', {
        run_id: 'wf-1',
      });
      expect(overview.isError).not.toBe(true);
      expect(overview.structuredContent).toHaveProperty('phases');
      expect(overview.structuredContent).not.toHaveProperty('agents');

      const unphased = await callTool(connection.client, 'workflow_status', {
        run_id: 'wf-1',
        phase: null,
      });
      expect(unphased.isError).not.toBe(true);
      expect(unphased.structuredContent).not.toHaveProperty('phases');
      expect(
        (
          unphased.structuredContent as { agents: { index: number }[] }
        ).agents.map((entry) => entry.index),
      ).toEqual([0, 5]);

      const invalid = await callTool(connection.client, 'workflow_status', {
        run_id: 'wf-1',
        phase: 3,
      });
      expect(invalid.isError).toBe(true);
    } finally {
      await connection.close();
    }
  });
});

describe('workflow_list', () => {
  it('carries each run description in its row', async () => {
    const f = await dispatcherFixture();
    vi.spyOn(f.host.workflows, 'list').mockResolvedValue({
      runs: [
        terminalRecord('completed'),
        runningRecord({
          run_id: 'wf-2',
          name: null,
          description: null,
        }),
      ],
    });
    const delegate = createTeamMateMcpDelegate({
      kind: 'dispatcher',
      dispatcher: f.host,
    });

    expect(
      await delegate.call({ name: 'workflow_list', arguments: {} }),
    ).toEqual({
      ok: true,
      structured: {
        runs: [
          {
            run_id: 'wf-1',
            description: 'Review the change from three angles',
            status: 'completed',
            phase: 'review',
            created_at: 1,
          },
          {
            run_id: 'wf-2',
            description: null,
            status: 'running',
            phase: 'review',
            created_at: 1,
          },
        ],
      },
    });
  });
});

describe('layer 3: the owner last tool on a Workflow agent', () => {
  function realMembers(value: unknown): TeammateCollection {
    if (!(value instanceof TeammateCollection))
      throw new Error('expected real TeamMate collection');
    return value;
  }

  it('reads a locked Workflow TeamMate by name while it runs and after the run closed it, without starting it', async () => {
    const f = await dispatcherFixture();
    await f.host.start();
    const locked = await realMembers(f.host.teammates).createLocked({
      name: 'workflow-reader',
      prompt: 'script',
      intent: 'Workflow agent',
    });
    const admission = await locked.submit({
      source: 'task',
      prompt: 'script work',
    });
    if (admission.status !== 'submitted')
      throw new Error('workflow agent not admitted');
    await f.provider.runtimes.at(-1)!.context.state.publish({
      kind: 'session',
      sessionId: 'workflow-session',
    });
    const records = [
      { kind: 'assistant_message', text: 'reading the diff' },
    ] as const;
    const read = vi
      .spyOn(f.provider, 'readRecentActivity')
      .mockResolvedValue({ records: [...records], truncated: false });
    const delegate = createTeamMateMcpDelegate({
      kind: 'dispatcher',
      dispatcher: f.host,
    });
    const expected = records.map((record) => ({
      ...record,
      occurred_at: null,
    }));

    const running = await delegate.call({
      name: 'last',
      arguments: { name: locked.name },
    });
    expect(running).toMatchObject({
      ok: true,
      structured: { records: expected },
    });

    // What a run does to its agents at a terminal: close while still locked,
    // then release the lock.
    await locked.close({ note: 'Workflow wf-1 completed' });
    const runtimes = f.provider.runtimes.length;
    expect(
      await delegate.call({ name: 'last', arguments: { name: locked.name } }),
    ).toMatchObject({ ok: true, structured: { records: expected } });
    locked.unlock();

    const closed = await delegate.call({
      name: 'last',
      arguments: { name: locked.name },
    });
    expect(closed).toMatchObject({
      ok: true,
      structured: { records: expected },
    });
    expect(await f.host.teammates.last(locked.name)).toMatchObject({
      teammate: { status: 'closed' },
      records: expected,
    });
    expect(read).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: 'workflow-session' }),
      expect.anything(),
    );
    expect(f.provider.runtimes).toHaveLength(runtimes);
  });
});

/**
 * The Workflow namespace's canonical Commands.
 *
 * A Workflow run belongs to the addressed dispatcher's own collection. There is
 * no caller-kind selector: a TeamLeader's Workflow surface is its own MCP
 * delegate, bound to the Team that delegate was built for, so nothing a
 * model sends can select a scope here. Run admission, concurrency, and record
 * semantics stay inside the workflow service.
 *
 * The run-request codec and the record projection live in the service's own
 * `requests.ts`, and a failure states its own reason and next step where it is
 * raised. The TeamMate MCP delegate that advertises the Workflow tools reads
 * the same helpers; neither adapter reads the other.
 */
import type { DispatcherCommandHost } from '../../command/host.js';
import type { CoreCommandDefinition } from '../../command/types.js';

import { commandPayload } from '../../command/payload.js';
import type { AnyCoreCommand } from '../../command/registry.js';
import {
  ANY,
  INTEGER,
  NON_EMPTY_STRING,
  OBJECT,
  STRING,
  objectSchema,
} from '../../command/schema.js';
import type { WorkflowOps } from './index.js';
import {
  workflowRunIdParam,
  workflowRunInput,
  workflowRunResult,
} from './requests.js';
import type {
  WorkflowListResult,
  WorkflowRunAccepted,
  WorkflowRunInput,
  WorkflowRunRecord,
  WorkflowStopResult,
} from './types.js';

interface WorkflowRunCommandInput {
  request: WorkflowRunInput;
}

interface WorkflowRunIdInput {
  runId: string;
}

export function workflowCommands(
  host: DispatcherCommandHost<{ workflows: WorkflowOps }>,
): readonly AnyCoreCommand[] {
  const run: CoreCommandDefinition<
    'workflow.run',
    WorkflowRunCommandInput,
    WorkflowRunAccepted
  > = {
    name: 'workflow.run',
    version: 1,
    input: objectSchema({
      script: NON_EMPTY_STRING,
      scriptPath: NON_EMPTY_STRING,
      args: ANY,
      max_concurrency: INTEGER,
    }),
    output: objectSchema(
      { run_id: STRING, description: { type: ['string', 'null'] } },
      ['run_id', 'description'],
    ),
    parse(payload) {
      return { request: workflowRunInput(commandPayload(payload)) };
    },
    async execute(context, input) {
      return host.addressedDispatcher(context).workflows.run(input.request);
    },
  };

  const status: CoreCommandDefinition<
    'workflow.status',
    WorkflowRunIdInput,
    WorkflowRunRecord
  > = {
    name: 'workflow.status',
    version: 1,
    input: objectSchema({ run_id: NON_EMPTY_STRING }, ['run_id']),
    output: OBJECT,
    parse: (payload) => runIdInput(payload),
    async execute(context, input) {
      return workflowRunResult(
        await host.addressedDispatcher(context).workflows.status({
          run_id: input.runId,
        }),
      );
    },
  };

  const stop: CoreCommandDefinition<
    'workflow.stop',
    WorkflowRunIdInput,
    WorkflowStopResult
  > = {
    name: 'workflow.stop',
    version: 1,
    input: objectSchema({ run_id: NON_EMPTY_STRING }, ['run_id']),
    output: OBJECT,
    parse: (payload) => runIdInput(payload),
    async execute(context, input) {
      return host.addressedDispatcher(context).workflows.stop({
        run_id: input.runId,
      });
    },
  };

  const list: CoreCommandDefinition<
    'workflow.list',
    Record<string, never>,
    WorkflowListResult
  > = {
    name: 'workflow.list',
    version: 1,
    input: objectSchema({}),
    output: OBJECT,
    parse: () => ({}),
    async execute(context) {
      const result = await host.addressedDispatcher(context).workflows.list();
      return { runs: result.runs.map(workflowRunResult) };
    },
  };

  return [run, status, stop, list] as unknown as readonly AnyCoreCommand[];
}

function runIdInput(
  payload: Parameters<typeof commandPayload>[0],
): WorkflowRunIdInput {
  return { runId: workflowRunIdParam(commandPayload(payload)) };
}

import type {
  JsonValue,
  PluginMcpServer,
  PluginMcpTool,
  PluginMcpToolResult,
} from '@excitedjs/dreamux-types';

import type { TeamSwarm } from './coordinator.js';
import type {
  JsonRecord,
  SwarmCaller,
  SwarmPlanTask,
  SwarmPlanThread,
  SwarmWorkspaceMode,
} from './types.js';

function asString(
  args: JsonRecord,
  key: string,
  required = false,
): string | undefined {
  const value = args[key];
  if (value === undefined) {
    if (required) throw new Error(`missing required parameter '${key}'`);
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`parameter '${key}' must be a string`);
  }
  return value;
}

function asStringArray(args: JsonRecord, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new Error(`parameter '${key}' must be an array of strings`);
  }
  return value as string[];
}

function asNumber(args: JsonRecord, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number') {
    throw new Error(`parameter '${key}' must be a number`);
  }
  return value;
}

function asNumberArray(args: JsonRecord, key: string): number[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'number')) {
    throw new Error(`parameter '${key}' must be an array of numbers`);
  }
  return value as number[];
}

function asBoolean(args: JsonRecord, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new Error(`parameter '${key}' must be a boolean`);
  }
  return value;
}

function parsePlanTask(raw: JsonValue | undefined): SwarmPlanTask | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error("parameter 'task' must be an object");
  }
  const obj = raw as Record<string, JsonValue>;
  const id = obj['id'];
  const title = obj['title'];
  const owner = obj['owner'] ?? null;
  const status = obj['status'] ?? 'pending';
  const notes = obj['notes'];
  if (typeof id !== 'string' || id.trim() === '') {
    throw new Error('task.id must be a non-empty string');
  }
  if (typeof title !== 'string' || title.trim() === '') {
    throw new Error('task.title must be a non-empty string');
  }
  if (owner !== null && typeof owner !== 'string') {
    throw new Error('task.owner must be a string or null');
  }
  if (
    status !== 'pending' &&
    status !== 'in_progress' &&
    status !== 'done' &&
    status !== 'blocked'
  ) {
    throw new Error(
      'task.status must be pending, in_progress, done, or blocked',
    );
  }
  if (notes !== undefined && typeof notes !== 'string') {
    throw new Error('task.notes must be a string');
  }
  return {
    id,
    title,
    owner,
    status,
    ...(notes !== undefined ? { notes } : {}),
  };
}

function parsePlanThread(
  raw: JsonValue | undefined,
): SwarmPlanThread | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error("parameter 'thread' must be an object");
  }
  const obj = raw as Record<string, JsonValue>;
  const id = obj['id'];
  const title = obj['title'];
  const channel = obj['channel'];
  const status = obj['status'] ?? 'open';
  if (typeof id !== 'string' || id.trim() === '') {
    throw new Error('thread.id must be a non-empty string');
  }
  if (typeof title !== 'string' || title.trim() === '') {
    throw new Error('thread.title must be a non-empty string');
  }
  if (typeof channel !== 'string' || channel.trim() === '') {
    throw new Error('thread.channel must be a non-empty string');
  }
  if (status !== 'open' && status !== 'resolved') {
    throw new Error("thread.status must be 'open' or 'resolved'");
  }
  return { id, title, channel, status };
}

async function runTool(
  fn: () => Promise<JsonRecord>,
): Promise<PluginMcpToolResult> {
  try {
    const structured = await fn();
    return { ok: true, structured };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Build the `swarm` PluginMcpServer scoped to either Coordinator or Worker. */
export function buildSwarmMcpServer(
  swarm: TeamSwarm,
  caller: SwarmCaller,
): PluginMcpServer {
  const allowedActions =
    caller.role === 'coordinator'
      ? ['title', 'models', 'status', 'add', 'kill', 'model', 'channel', 'plan']
      : ['models', 'status', 'add', 'kill', 'channel'];

  const swarmTool: PluginMcpTool = {
    descriptor: {
      name: 'swarm',
      title: 'Manage Dreamux Swarm',
      description:
        caller.role === 'coordinator'
          ? 'Manage the Swarm roster, models, channels, title, and plan. Actions: title, models, status, add, kill, model, channel, plan.'
          : 'Inspect Swarm status/models, add scoped helpers, kill helpers you added, or manage channel subscriptions for yourself and your helpers.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: allowedActions },
          title: { type: 'string' },
          name: { type: 'string' },
          brief: { type: 'string' },
          model: { type: 'string' },
          reason: { type: 'string' },
          workspace: { type: 'string', enum: ['inherit', 'share'] },
          channels: { type: 'array', items: { type: 'string' } },
          n: { type: 'integer', minimum: 1, maximum: 32 },
          tasks: { type: 'array', items: { type: 'string' } },
          channel_op: {
            type: 'string',
            enum: ['create', 'list', 'subscribe', 'unsubscribe', 'archive'],
          },
          channel: { type: 'string' },
          description: { type: 'string' },
          member: { type: 'string' },
          plan_op: {
            type: 'string',
            enum: [
              'get',
              'set_goal',
              'upsert_task',
              'remove_task',
              'upsert_thread',
            ],
          },
          goal: { type: 'string' },
          task_id: { type: 'string' },
          task: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'title'],
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              owner: { type: ['string', 'null'] },
              status: {
                type: 'string',
                enum: ['pending', 'in_progress', 'done', 'blocked'],
              },
              notes: { type: 'string' },
            },
          },
          thread: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'title', 'channel'],
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              channel: { type: 'string' },
              status: { type: 'string', enum: ['open', 'resolved'] },
            },
          },
        },
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
      },
    },
    execute: (args) =>
      runTool(async () => {
        const action = asString(args, 'action', true)!;
        if (!allowedActions.includes(action)) {
          throw new Error(
            `action '${action}' is not allowed for ${caller.role} @${caller.alias}`,
          );
        }
        switch (action) {
          case 'title':
            return swarm.setTitle(asString(args, 'title', true)!);
          case 'models':
            return swarm.listModels();
          case 'status':
            return swarm.status();
          case 'add': {
            const workspace = asString(args, 'workspace') as
              SwarmWorkspaceMode | undefined;
            return swarm.addWorkers(caller, {
              name: asString(args, 'name', true)!,
              brief: asString(args, 'brief', true)!,
              model: asString(args, 'model'),
              workspace,
              channels: asStringArray(args, 'channels'),
              n: asNumber(args, 'n'),
              tasks: asStringArray(args, 'tasks'),
            });
          }
          case 'kill':
            return swarm.killWorkers(caller, asString(args, 'name', true)!);
          case 'model':
            return swarm.switchModel(caller, {
              name: asString(args, 'name', true)!,
              model: asString(args, 'model', true)!,
              reason: asString(args, 'reason'),
            });
          case 'channel': {
            const op = (asString(args, 'channel_op') ?? 'list') as
              'create' | 'list' | 'subscribe' | 'unsubscribe' | 'archive';
            return swarm.manageChannel(caller, {
              op,
              channel: asString(args, 'channel'),
              description: asString(args, 'description'),
              member: asString(args, 'member'),
            });
          }
          case 'plan': {
            const op = (asString(args, 'plan_op') ?? 'get') as
              | 'get'
              | 'set_goal'
              | 'upsert_task'
              | 'remove_task'
              | 'upsert_thread';
            return swarm.managePlan(caller, {
              op,
              goal: asString(args, 'goal'),
              task: parsePlanTask(args['task']),
              taskId: asString(args, 'task_id'),
              thread: parsePlanThread(args['thread']),
            });
          }
          default:
            throw new Error(`unknown swarm action '${action}'`);
        }
      }),
  };

  const postTool: PluginMcpTool = {
    descriptor: {
      name: 'post_message',
      title: 'Post to Swarm Board',
      description:
        'Append a message to the shared Swarm board. Use @<alias>, @<group>, @all, @#<channel>, or @coordinator to wake targeted recipients.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: {
          text: { type: 'string' },
          channel: { type: 'string' },
        },
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
      },
    },
    execute: (args) =>
      runTool(() =>
        swarm.postMessage(caller, {
          text: asString(args, 'text', true)!,
          channel: asString(args, 'channel'),
        }),
      ),
  };

  const readTool: PluginMcpTool = {
    descriptor: {
      name: 'read_board',
      title: 'Read Swarm Board',
      description:
        'Read messages from the shared Swarm board by sequence number, limit, explicit seqs, or channel, optionally including current Swarm status.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          since: { type: 'integer', minimum: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
          seqs: { type: 'array', items: { type: 'integer', minimum: 1 } },
          channel: { type: 'string' },
          status: { type: 'boolean' },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    execute: (args) =>
      runTool(() =>
        swarm.readBoard(caller, {
          since: asNumber(args, 'since'),
          limit: asNumber(args, 'limit'),
          seqs: asNumberArray(args, 'seqs'),
          channel: asString(args, 'channel'),
          status: asBoolean(args, 'status'),
        }),
      ),
  };

  return {
    name: 'swarm',
    tools: [swarmTool, postTool, readTool],
  };
}

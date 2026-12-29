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

async function runToolWithText(
  fn: () => Promise<{
    readonly structured: JsonRecord;
    readonly text?: string;
  }>,
): Promise<PluginMcpToolResult> {
  try {
    const res = await fn();
    return {
      ok: true,
      structured: res.structured,
      ...(res.text !== undefined ? { text: res.text } : {}),
    };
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
      : ['models', 'status', 'add', 'kill', 'model', 'channel'];

  const swarmTool: PluginMcpTool = {
    descriptor: {
      name: 'swarm',
      title: 'Manage Dreamux Swarm',
      description:
        caller.role === 'coordinator'
          ? 'Manage the swarm of agents working with you on the shared message board. Actions: `add` spawns a worker under a roster name (or `<name>-1`..`<name>-<k>` when `tasks` or `n` is set) and posts `brief` publicly as `@<name> <brief>` (by default a worker starts fresh, so `brief` must state what it owns, what it must not touch, and what done looks like; `workspace:"share"` allocates an isolated managed git worktree while `"inherit"` shares your workspace); `models` lists configured runtimes; `status` reports every member\'s state (`waiting`, `working`, `stopped`, `killed`), model, read/post seqs, and channels; `model` hands off an idle worker or group to another runtime keeping its alias and recent visible board context; `kill` permanently closes a worker or group and deletes its `share` worktree (land work first); `title` names the swarm; `channel` manages topic channels (`create`, `list`, `subscribe`, `unsubscribe`, `archive`); `plan` maintains the shared goal, tasks, and threads.'
          : 'Inspect swarm `status` and `models`, `add` scoped helpers (reporting back to you by name), `kill` or switch `model` of idle helpers you added, or manage `channel` (`list`, `subscribe`, `unsubscribe`) for yourself and your helpers.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: allowedActions,
            description:
              'What to do: status, models, add, model, kill, title, channel, or plan.',
          },
          title: {
            type: 'string',
            description:
              'Short display title for the swarm (coordinator only).',
          },
          name: {
            type: 'string',
            description:
              'Roster name of the worker for add, model, and kill (or base name when n > 1 or tasks is set). Lowercase, up to 24 of a-z, 0-9, -, _; not all, watchdog, coordinator, or coordinator-*.',
          },
          brief: {
            type: 'string',
            description:
              "The worker's assignment for add: what it owns, what it must not touch, and what done looks like. Posted publicly on the board.",
          },
          model: {
            type: 'string',
            description:
              'Configured Dreamux agent runtime id for add or model handoff. Leave unset on add to use the Team default.',
          },
          reason: {
            type: 'string',
            description: 'Optional reason recorded in a model handoff prompt.',
          },
          workspace: {
            type: 'string',
            enum: ['inherit', 'share'],
            description:
              'Where each worker works on add: `inherit` (default) reuses your workspace; `share` allocates an isolated managed git worktree deleted on kill.',
          },
          channels: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Topic channels to subscribe the worker to on add (everyone always sees main; first non-main channel becomes the worker default post channel).',
          },
          n: {
            type: 'integer',
            minimum: 1,
            maximum: 32,
            description:
              'Number of homogeneous copies to spawn (<name>-1..<name>-<n>) sharing one brief.',
          },
          tasks: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Per-worker slice targets for a sharded group (<name>-1..<name>-<len(tasks)>), each combined with the shared brief.',
          },
          channel_op: {
            type: 'string',
            enum: ['create', 'list', 'subscribe', 'unsubscribe', 'archive'],
            description: 'Operation for action="channel".',
          },
          channel: {
            type: 'string',
            description: 'Channel name (without leading #).',
          },
          description: {
            type: 'string',
            description: 'Short topic description when creating a channel.',
          },
          member: {
            type: 'string',
            description:
              'Target worker alias for channel subscribe/unsubscribe (defaults to caller).',
          },
          plan_op: {
            type: 'string',
            enum: [
              'get',
              'set_goal',
              'upsert_task',
              'remove_task',
              'upsert_thread',
            ],
            description: 'Operation for action="plan".',
          },
          goal: { type: 'string', description: 'Shared swarm goal text.' },
          task_id: {
            type: 'string',
            description: 'Task id to remove on plan_op="remove_task".',
          },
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
        'Post a message to the swarm message board, where every agent can read it. Messages are tagged with your agent id.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: {
          text: {
            type: 'string',
            description:
              'The message to post. Use @<alias>, @<group>, @all, @#<channel>, or @coordinator as wakeup doorbells (never CC).',
          },
          channel: {
            type: 'string',
            description:
              "Channel to post in (without leading #). Defaults to the worker's first subscribed non-main channel, or 'main' for the coordinator and main-only workers.",
          },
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
        'Read messages from the swarm message board, oldest first. Each message carries a sequence number; pass the last one you have seen as `since` to read only what came after it, or `seqs` to read named messages and nothing else. Without `since` you get the most recent messages.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          since: {
            type: 'integer',
            minimum: 0,
            description:
              'Return the oldest messages after this sequence number, rather than the most recent ones.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 200,
            description: 'Most messages to return. Default: 20.',
          },
          seqs: {
            type: 'array',
            items: { type: 'integer', minimum: 1 },
            description:
              'Return exactly these messages, by sequence number, ignoring `since` and `limit`.',
          },
          channel: {
            type: 'string',
            description:
              "Channel to read; pass '*' for every channel, or omit to read your own view.",
          },
          status: {
            type: 'boolean',
            description:
              "Return the compact roster status table instead of messages: each member's state, read #seq, last post, and channels.",
          },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    execute: (args) =>
      runToolWithText(() =>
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

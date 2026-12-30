import type {
  JsonSchema,
  McpToolResult,
  PluginMcpServer,
  PluginMcpTool,
} from '@excitedjs/dreamux-types';

import type { TeamSwarm } from './coordinator.js';
import { parsePlanContent } from './plan.js';
import {
  SwarmDomainError,
  type JsonRecord,
  type SwarmCaller,
  type SwarmWorkspaceMode,
} from './types.js';

function asString(
  args: JsonRecord,
  key: string,
  required = false,
): string | undefined {
  const value = args[key];
  if (value === undefined) {
    if (required) {
      throw new SwarmDomainError(`missing required parameter '${key}'`);
    }
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new SwarmDomainError(`parameter '${key}' must be a string`);
  }
  return value;
}

function asWorkspaceMode(args: JsonRecord): SwarmWorkspaceMode | undefined {
  const value = asString(args, 'workspace');
  if (value === undefined) return undefined;
  if (value !== 'inherit' && value !== 'share') {
    throw new SwarmDomainError(
      `parameter 'workspace' must be 'inherit' or 'share'`,
    );
  }
  return value;
}

function asStringArray(args: JsonRecord, key: string): string[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new SwarmDomainError(
      `parameter '${key}' must be an array of strings`,
    );
  }
  return value as string[];
}

function asNumber(args: JsonRecord, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number') {
    throw new SwarmDomainError(`parameter '${key}' must be a number`);
  }
  return value;
}

function asNumberArray(args: JsonRecord, key: string): number[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'number')) {
    throw new SwarmDomainError(
      `parameter '${key}' must be an array of numbers`,
    );
  }
  return value as number[];
}

function asBoolean(args: JsonRecord, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new SwarmDomainError(`parameter '${key}' must be a boolean`);
  }
  return value;
}

const shardTasksSchema = {
  type: 'array',
  minItems: 1,
  items: { type: 'string' },
};
const planTasksSchema = {
  type: 'object',
  additionalProperties: { type: 'string', minLength: 1 },
};

const coordinatorProperties: JsonSchema = {
  title: {
    type: 'string',
    description: 'Short display title for the swarm.',
  },
  description: {
    type: 'string',
    description: 'Short topic description when creating a channel.',
  },
  goal: {
    type: ['object', 'null'],
    additionalProperties: false,
    required: ['title'],
    properties: {
      title: {
        type: 'string',
        minLength: 1,
        description: 'Short title describing the swarm goal.',
      },
      line: {
        type: 'string',
        description: 'Optional one-line subtitle expanding on the goal.',
      },
    },
    description: 'Shared goal for action="plan", or null.',
  },
  tasks: {
    anyOf: [shardTasksSchema, planTasksSchema],
    description:
      'For add, a list of per-worker slices. For plan, a map from worker names to short task descriptions.',
  },
  threads: {
    type: 'array',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'title', 'tasks'],
      properties: {
        id: {
          type: 'string',
          minLength: 1,
          description: 'Stable identifier for this outcome thread.',
        },
        title: {
          type: 'string',
          minLength: 1,
          description: 'Short display title for this outcome thread.',
        },
        goal: {
          type: 'string',
          description: 'Optional goal statement for this outcome thread.',
        },
        tasks: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: 'List of task names belonging to this thread.',
        },
      },
    },
    description:
      'Outcome groups for action="plan". Each thread lists its task names.',
  },
};

async function runTool(fn: () => Promise<JsonRecord>): Promise<McpToolResult> {
  try {
    const value = await fn();
    return { ok: true, value };
  } catch (error) {
    if (error instanceof SwarmDomainError) {
      return { ok: false, message: error.message };
    }
    throw error;
  }
}

async function runToolWithText(
  fn: () => Promise<{
    readonly value: JsonRecord;
    readonly text?: string;
  }>,
): Promise<McpToolResult> {
  try {
    const res = await fn();
    return {
      ok: true,
      value: res.value,
      ...(res.text !== undefined ? { text: res.text } : {}),
    };
  } catch (error) {
    if (error instanceof SwarmDomainError) {
      return { ok: false, message: error.message };
    }
    throw error;
  }
}

/** Build the `swarm` PluginMcpServer scoped to either Coordinator or Worker. */
export function buildSwarmMcpServer(
  swarm: TeamSwarm,
  caller: SwarmCaller,
): PluginMcpServer {
  const coordinator = caller.role === 'coordinator';
  const workerActions = ['status', 'add', 'kill', 'channel'];
  const allowedActions = coordinator
    ? [...workerActions, 'title', 'plan']
    : workerActions;
  const workerChannelOps = ['list', 'subscribe', 'unsubscribe'] as const;
  const coordinatorChannelOps = [
    ...workerChannelOps,
    'create',
    'archive',
  ] as const;
  const allowedChannelOps = coordinator
    ? coordinatorChannelOps
    : workerChannelOps;

  const swarmTool: PluginMcpTool = {
    descriptor: {
      name: 'swarm',
      title: 'Manage Dreamux Swarm',
      description: coordinator
        ? 'Manage agents collaborating on the shared swarm board. ' +
          '`add` publishes a brief and starts a worker or numbered group (`tasks` or `n`). State each worker’s ownership, constraints, and completion criteria. A partial start reports `added` and `failed` aliases. ' +
          'Pass `agent_runtime` on every `add`. Discover IDs through `teammate.get_capabilities`. `status` shows member states, agent runtimes, read and post sequences, and channels. ' +
          '`kill` permanently closes a worker or group and reports `worktrees` with cleanup states and paths, including retained checkouts. ' +
          '`title` names the swarm. `channel` manages topic channels. `plan` maintains the shared goal, tasks, and threads.'
        : 'Inspect swarm `status`, `add` scoped helpers with an explicit `agent_runtime` (reporting back to you by name), `kill` helpers you added, or manage `channel` (`list`, `subscribe`, `unsubscribe`) for yourself and your helpers.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          ...(coordinator ? coordinatorProperties : {}),
          action: {
            type: 'string',
            enum: allowedActions,
            description: 'Select a swarm action.',
          },
          name: {
            type: 'string',
            description:
              'Roster name of the worker for add and kill (or base name for a numbered group). Lowercase, up to 24 of a-z, 0-9, -, _; not all, watchdog, coordinator, or coordinator-*.',
          },
          brief: {
            type: 'string',
            description:
              "The worker's assignment for add: what it owns, what it must not touch, and what done looks like. Posted publicly on the board.",
          },
          agent_runtime: {
            type: 'string',
            minLength: 1,
            pattern: '\\S',
            description: 'Configured Dreamux runtime ID. Required for add.',
          },
          workspace: {
            type: 'string',
            enum: ['inherit', 'share'],
            description:
              'Where each worker works on add: `inherit` (default) reuses your workspace. `share` allocates an isolated managed git worktree eligible for cleanup on kill.',
          },
          channels: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Topic channels to subscribe the worker to on add. The first unarchived topic is the default post channel, with main as the fallback.',
          },
          n: {
            type: 'integer',
            minimum: 1,
            maximum: 32,
            description:
              'Number of homogeneous copies to spawn (<name>-1..<name>-<n>) sharing one brief.',
          },
          channel_op: {
            type: 'string',
            enum: allowedChannelOps,
            description: 'Operation for action="channel".',
          },
          channel: {
            type: 'string',
            description: 'Channel name (without leading #).',
          },
          member: {
            type: 'string',
            description:
              'Target worker alias for channel subscribe/unsubscribe (defaults to caller).',
          },
        },
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
      },
    },
    execute: (args) =>
      runTool(async () => {
        const action = asString(args, 'action', true)!;
        if (!allowedActions.includes(action)) {
          throw new SwarmDomainError(
            `action '${action}' is not allowed for ${caller.role} @${caller.alias}`,
          );
        }
        switch (action) {
          case 'title':
            return swarm.setTitle(asString(args, 'title', true)!);
          case 'status':
            return swarm.status(caller);
          case 'add': {
            if (!coordinator && args['tasks'] !== undefined) {
              throw new SwarmDomainError(
                'only the coordinator may add a sharded task list',
              );
            }
            return swarm.addWorkers(caller, {
              name: asString(args, 'name', true)!,
              brief: asString(args, 'brief', true)!,
              agentRuntime: asString(args, 'agent_runtime', true)!,
              workspace: asWorkspaceMode(args),
              channels: asStringArray(args, 'channels'),
              n: asNumber(args, 'n'),
              tasks: asStringArray(args, 'tasks'),
            });
          }
          case 'kill':
            return swarm.killWorkers(caller, asString(args, 'name', true)!);
          case 'channel': {
            const requested = asString(args, 'channel_op') ?? 'list';
            const op = allowedChannelOps.find(
              (candidate) => candidate === requested,
            );
            if (op === undefined) {
              throw new SwarmDomainError(
                `channel operation '${requested}' is not allowed for ${caller.role}`,
              );
            }
            return swarm.manageChannel(caller, {
              op,
              channel: asString(args, 'channel'),
              description: asString(args, 'description'),
              member: asString(args, 'member'),
            });
          }
          case 'plan': {
            const goal = args['goal'];
            const tasks = args['tasks'];
            const threads = args['threads'];
            return swarm.managePlan(
              goal === undefined && tasks === undefined && threads === undefined
                ? undefined
                : parsePlanContent({ goal, tasks, threads }),
            );
          }
          default:
            throw new SwarmDomainError(`unknown swarm action '${action}'`);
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
              "Channel to post in (without leading #). Defaults to the worker's first unarchived subscribed topic, with 'main' as the fallback and the coordinator default.",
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

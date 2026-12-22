import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';

import {
  agent,
  ndJsonStream,
  RequestError,
  type AgentConnection,
  type AgentRequestContext,
  type PromptRequest,
  type PromptResponse,
} from '@agentclientprotocol/sdk';
import type {
  AgentRuntimeCreateContext,
  AgentRuntimeEvent,
  AgentRuntimeStateUpdate,
  DreamuxLogger,
  RuntimeAdmission,
} from '@excitedjs/dreamux-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  defaultAntigravityConfig,
  type AntigravityConfig,
} from '../src/config.js';
import { ACP_TURN_IDLE_TIMEOUT_MS, AcpRuntime } from '../src/acp/runtime.js';

const mock = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('@excitedjs/dreamux-utils', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@excitedjs/dreamux-utils')>();
  return {
    ...actual,
    SupervisedChild: class {
      constructor(launch: unknown) {
        (mock.current as FakeAgy).launch = launch;
      }
      onExit(
        handler: (exit: {
          code: number | null;
          signal: NodeJS.Signals | null;
        }) => void,
      ): void {
        (mock.current as FakeAgy).onExit = handler;
      }
      onError(): void {}
      async start(): Promise<unknown> {
        return (mock.current as FakeAgy).child;
      }
      async stop(): Promise<void> {
        (mock.current as FakeAgy).close();
      }
    },
  };
});

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  return {
    promise: new Promise<T>((done, fail) => {
      resolve = done;
      reject = fail;
    }),
    resolve,
    reject,
  };
}

const logger: DreamuxLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  trace() {},
  child: () => logger,
};

class FakeAgy {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly stderr = new PassThrough();
  readonly prompts: Array<{
    ctx: AgentRequestContext<PromptRequest>;
    result: ReturnType<typeof deferred<PromptResponse>>;
  }> = [];
  readonly writes: unknown[] = [];
  readonly configured: unknown[] = [];
  readonly held: Array<() => void> = [];
  holdPromptWrites = false;
  holdNew: ReturnType<typeof deferred<void>> | null = null;
  launch: unknown;
  onExit:
    | ((exit: { code: number | null; signal: NodeJS.Signals | null }) => void)
    | null = null;
  sessionId = 'native-session';
  loadId: string | null = null;
  newCount = 0;
  setup: unknown;
  readonly connection: AgentConnection;
  readonly child: {
    stdin: Writable;
    stdout: PassThrough;
    stderr: PassThrough;
    exitCode: null;
    signalCode: null;
  };

  constructor() {
    const app = agent()
      .onRequest('initialize', () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      }))
      .onRequest('session/new', async ({ params }) => {
        this.newCount += 1;
        this.setup = params;
        await this.holdNew?.promise;
        return { sessionId: this.sessionId };
      })
      .onRequest('session/load', async ({ params, client }) => {
        this.setup = params;
        await client.notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'replayed',
            content: { type: 'text', text: 'old' },
          },
        });
        return { sessionId: this.loadId ?? params.sessionId, _meta: {} };
      })
      .onRequest('session/prompt', (ctx) => {
        const result = deferred<PromptResponse>();
        this.prompts.push({ ctx, result });
        return result.promise;
      })
      .onRequest('session/set_config_option', ({ params }) => {
        this.configured.push(params);
        return { configOptions: [] };
      });
    this.connection = app.connect(
      ndJsonStream(
        Writable.toWeb(this.output) as WritableStream<Uint8Array>,
        Readable.toWeb(this.input) as ReadableStream<Uint8Array>,
      ),
    );
    const stdin = new Writable({
      write: (bytes: Buffer, _encoding, done) => {
        const message = JSON.parse(bytes.toString()) as { method?: string };
        this.writes.push(message);
        this.input.write(bytes);
        if (message.method === 'session/prompt' && this.holdPromptWrites)
          this.held.push(() => done());
        else done();
      },
    });
    this.child = {
      stdin,
      stdout: this.output,
      stderr: this.stderr,
      exitCode: null,
      signalCode: null,
    };
  }

  release(): void {
    for (const callback of this.held.splice(0)) callback();
  }
  close(): void {
    this.release();
    this.connection.close();
    this.input.destroy();
    this.output.destroy();
    this.stderr.destroy();
    this.child.stdin.destroy();
  }
}

let root: string;
let peer: FakeAgy;
let runtime: AcpRuntime | null;
let events: AgentRuntimeEvent[];
let states: AgentRuntimeStateUpdate[];
let failState: string | null;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dreamux-acp-test-'));
  peer = new FakeAgy();
  mock.current = peer;
  events = [];
  states = [];
  failState = null;
  runtime = null;
});

afterEach(async () => {
  vi.useRealTimers();
  await runtime?.stop().catch(() => undefined);
  peer.close();
  await rm(root, { recursive: true, force: true });
});

function create(
  sessionId: string | null = null,
  overrides: Partial<AntigravityConfig> = {},
  features: {
    prompt?: boolean;
    replace?: boolean;
    skillAddDir?: string | null;
    mcpServers?: AgentRuntimeCreateContext<AntigravityConfig>['mcpServers'];
  } = {},
): AcpRuntime {
  const config = {
    ...defaultAntigravityConfig(),
    transport: 'acp' as const,
    extra_env: { HOME: root },
    ...overrides,
  };
  const context: AgentRuntimeCreateContext<AntigravityConfig> = {
    identity: { runtimeId: 'runtime', sessionId },
    config,
    cwd: root,
    mcpServers: features.mcpServers ?? [
      {
        name: 'selected',
        command: 'example',
        args: ['--example'],
        env: { TEST_VALUE: 'public' },
      },
    ],
    skillSources: [],
    ...(features.prompt
      ? {
          systemPrompt: {
            ...(features.replace ? { replace: 'replacement-only text' } : {}),
            append: ['first fragment', 'second fragment'],
          },
        }
      : {}),
    disabledFeatures: [],
    paths: {
      cacheDir: () => root,
      logsDir: () => root,
      runtimeSocketDirs: () => [],
    },
    state: {
      async publish(update) {
        if (update.kind === failState) {
          const error = new Error('state lease revoked');
          error.name = 'AgentRuntimeStateLeaseRevokedError';
          throw error;
        }
        states.push(update);
      },
    },
    events: (event) => events.push(event),
    logger,
  };
  runtime = new AcpRuntime(context, {
    nativeLogPath: join(root, 'native.log'),
    skillAddDir: features.skillAddDir ?? null,
  });
  return runtime;
}

async function say(text: string, messageId?: string): Promise<void> {
  await peer.connection.client.notify('session/update', {
    sessionId: peer.loadId ?? peer.sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      ...(messageId === undefined ? {} : { messageId }),
      content: { type: 'text', text },
    },
  });
}

async function submitted(
  promise: Promise<RuntimeAdmission>,
): Promise<Extract<RuntimeAdmission, { status: 'submitted' }>> {
  const result = await promise;
  expect(result.status).toBe('submitted');
  if (result.status !== 'submitted') throw new Error('not submitted');
  return result;
}

async function waitPrompts(count: number): Promise<void> {
  await vi.waitFor(() => expect(peer.prompts).toHaveLength(count));
}

describe('native ACP runtime', () => {
  it('publishes the native session and ready only after setup with exact selected MCP servers', async () => {
    const instance = create();
    await expect(instance.start()).resolves.toEqual({ continuity: 'fresh' });
    expect(states).toEqual([
      { kind: 'status', status: 'starting' },
      { kind: 'session', sessionId: 'native-session' },
      { kind: 'status', status: 'ready' },
    ]);
    expect(peer.setup).toEqual({
      cwd: root,
      mcpServers: [
        {
          name: 'selected',
          command: 'example',
          args: ['--example'],
          env: [{ name: 'TEST_VALUE', value: 'public' }],
        },
      ],
      _meta: {
        antigravity: {
          eagerMcpServers: ['selected'],
        },
      },
    });
    expect(peer.launch).toMatchObject({
      kind: 'spawn',
      args: [
        'acp',
        '--stdio',
        '--dangerously-skip-permissions',
        '--log-file',
        join(root, 'native.log'),
      ],
    });
  });

  it('uses native prompt append when replacement and append coexist', async () => {
    const skillAddDir = join(root, 'cache-skills');
    const instance = create(
      null,
      {},
      { prompt: true, replace: true, skillAddDir },
    );
    await instance.start();
    expect(peer.launch).toMatchObject({
      args: [
        'acp',
        '--stdio',
        '--dangerously-skip-permissions',
        '--add-dir',
        skillAddDir,
        '--log-file',
        join(root, 'native.log'),
      ],
    });
    expect((peer.launch as { args: string[] }).args).not.toContain('--agent');
    expect(peer.setup).toMatchObject({
      _meta: {
        antigravity: {
          systemPrompt: { append: 'first fragment\n\nsecond fragment' },
          eagerMcpServers: ['selected'],
        },
      },
    });
  });

  it('opts hyphenated and multi-server catalogs into eager loading on session/new without forceAllToolsEager', async () => {
    const servers = [
      { name: 'team', command: 'dreamux', args: ['mcp'] },
      { name: 'channel-feishu', command: 'dreamux', args: ['mcp'] },
      { name: 'teammate', command: 'dreamux', args: ['mcp'] },
    ];
    const instance = create(null, {}, { mcpServers: servers });
    await instance.start();
    expect(peer.setup).toMatchObject({
      _meta: {
        antigravity: {
          eagerMcpServers: ['team', 'channel-feishu', 'teammate'],
        },
      },
    });
    expect(peer.setup).not.toHaveProperty(
      '_meta.antigravity.forceAllToolsEager',
    );
  });

  it('opts hyphenated and multi-server catalogs into eager loading on session/load', async () => {
    const servers = [
      { name: 'team', command: 'dreamux', args: ['mcp'] },
      { name: 'channel-feishu', command: 'dreamux', args: ['mcp'] },
      { name: 'teammate', command: 'dreamux', args: ['mcp'] },
    ];
    peer.loadId = 'resumed-session';
    const instance = create('resumed-session', {}, { mcpServers: servers });
    await instance.start();
    expect(peer.setup).toMatchObject({
      sessionId: 'resumed-session',
      _meta: {
        antigravity: {
          eagerMcpServers: ['team', 'channel-feishu', 'teammate'],
        },
      },
    });
  });

  it('keeps only systemPrompt.append under _meta.antigravity when mcpServers is empty', async () => {
    const instance = create(null, {}, { prompt: true, mcpServers: [] });
    await instance.start();
    expect(peer.setup).toEqual({
      cwd: root,
      mcpServers: [],
      _meta: {
        antigravity: {
          systemPrompt: { append: 'first fragment\n\nsecond fragment' },
        },
      },
    });
  });

  it('omits _meta when both systemPrompt.append and mcpServers are empty', async () => {
    const instance = create(null, {}, { mcpServers: [] });
    await instance.start();
    expect(peer.setup).toEqual({
      cwd: root,
      mcpServers: [],
    });
  });

  it('applies model and effort through native session options and passes configured args', async () => {
    const instance = create(null, {
      model: 'test-model',
      effort: 'high',
      extra_args: ['--public-flag'],
    });
    await instance.start();
    expect(peer.configured).toEqual([
      { sessionId: 'native-session', configId: 'model', value: 'test-model' },
      { sessionId: 'native-session', configId: 'thought_level', value: 'high' },
    ]);
    expect(peer.launch).toMatchObject({
      args: expect.arrayContaining(['--public-flag']),
    });
  });

  it('loads the exact prior ID without emitting or leaking replay into a subsequent empty turn, and rejects a different native ID', async () => {
    peer.loadId = 'previous';
    const instance = create('previous');
    await expect(instance.start()).resolves.toEqual({ continuity: 'resumed' });
    expect(events).toEqual([]);
    expect(peer.newCount).toBe(0);

    // An empty turn after session/load must not inherit the replayed chunk text.
    const empty = await submitted(
      instance.submit({ text: 'EMPTY-AFTER-LOAD' }),
    );
    await waitPrompts(1);
    peer.prompts[0]!.result.resolve({ stopReason: 'end_turn' });
    await expect(empty.submission.settled).resolves.toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: null },
    });

    await instance.stop();
    peer.close();
    peer = new FakeAgy();
    peer.loadId = 'different';
    mock.current = peer;
    runtime = create('previous');
    await expect(runtime.start()).rejects.toThrow('different session');
    expect(peer.newCount).toBe(0);
  });

  it('admits at the direct write callback and settles from ACP wire chunks without any transcript file', async () => {
    const instance = create();
    await instance.start();
    const admission = await submitted(instance.submit({ text: 'FIRST' }));
    await waitPrompts(1);
    await say('PUBLIC-');
    await say('RESULT');
    peer.prompts[0]!.result.resolve({ stopReason: 'end_turn' });
    await expect(admission.submission.settled).resolves.toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'PUBLIC-RESULT' },
    });
  });

  it('accepts a matching native terminal before the delayed stdio callback', async () => {
    const instance = create();
    await instance.start();
    peer.holdPromptWrites = true;
    const pending = instance.submit({ text: 'EARLY' });
    await waitPrompts(1);
    expect(peer.held).toHaveLength(1);
    await say('NATIVE-EARLY');
    peer.prompts[0]!.result.resolve({ stopReason: 'end_turn' });
    const admission = await submitted(pending);
    await expect(admission.submission.settled).resolves.toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'NATIVE-EARLY' },
    });
    peer.release();
  });

  it('accepts a matching native error response before the delayed stdio callback and closes display with turn.ended failed', async () => {
    const instance = create();
    await instance.start();
    peer.holdPromptWrites = true;
    const pending = instance.submit({ text: 'EARLY-ERROR' });
    await waitPrompts(1);
    peer.prompts[0]!.result.reject(
      new RequestError(-32603, 'native permission rejection'),
    );
    const admission = await submitted(pending);
    await expect(admission.submission.settled).resolves.toEqual({
      kind: 'failed',
      error: expect.objectContaining({ code: -32603 }),
    });
    expect(events.some((event) => event.kind === 'turn.result')).toBe(false);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'turn.ended',
        status: 'failed',
        reason: expect.stringContaining('native permission rejection'),
      }),
    );
    peer.release();
  });

  it('does not block or fold a completed written prompt onto a queued unwritten prompt', async () => {
    const instance = create();
    await instance.start();
    peer.holdPromptWrites = true;
    const pendingA = instance.submit({ text: 'WRITTEN-A' });
    await waitPrompts(1);
    // B is registered in prompts while A's write callback is still held, so B
    // has not started writing to stdin yet.
    const pendingB = instance.submit({ text: 'UNWRITTEN-B' });
    expect(peer.prompts).toHaveLength(1);

    await say('ANSWER-A');
    peer.prompts[0]!.result.resolve({ stopReason: 'end_turn' });
    const admittedA = await submitted(pendingA);
    await expect(admittedA.submission.settled).resolves.toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'ANSWER-A' },
    });

    peer.holdPromptWrites = false;
    peer.release();
    await waitPrompts(2);
    const admittedB = await submitted(pendingB);
    await say('ANSWER-B');
    peer.prompts[1]!.result.resolve({ stopReason: 'end_turn' });
    await expect(admittedB.submission.settled).resolves.toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'ANSWER-B' },
    });
    expect(events.filter((event) => event.kind === 'turn.result')).toHaveLength(
      2,
    );
  });

  it.each([0, 1])(
    'folds concurrent written prompts into one shared frozen completion when request %s hands off first',
    async (early) => {
      const instance = create();
      await instance.start();
      const a = await submitted(instance.submit({ text: 'DUPLICATE' }));
      const b = await submitted(instance.submit({ text: 'DUPLICATE' }));
      await waitPrompts(2);
      peer.prompts[early]!.result.resolve({ stopReason: 'end_turn' });
      await say('SHARED');
      peer.prompts[1 - early]!.result.resolve({ stopReason: 'end_turn' });
      const [first, second] = await Promise.all([
        a.submission.settled,
        b.submission.settled,
      ]);
      expect(first).toEqual({
        kind: 'completion',
        completion: { status: 'completed', resultText: 'SHARED' },
      });
      expect(second).toEqual(first);
      if (first.kind === 'completion' && second.kind === 'completion')
        expect(first.completion).toBe(second.completion);
      expect(
        events.filter((event) => event.kind === 'turn.result'),
      ).toHaveLength(1);
      expect(
        events.filter((event) => event.kind === 'turn.ended'),
      ).toHaveLength(1);
    },
  );

  it('handles mid-tool handoff without settling on the early end_turn or leaking pre-tool narration', async () => {
    const instance = create();
    await instance.start();
    const first = await submitted(instance.submit({ text: 'RUN-TOOL' }));
    await waitPrompts(1);
    await say('Running tool now...');
    await peer.prompts[0]!.ctx.client.notify('session/update', {
      sessionId: 'native-session',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        name: 'run_command',
        title: 'sleep 1',
        status: 'in_progress',
      },
    });
    const second = await submitted(instance.submit({ text: 'STEER-B' }));
    await waitPrompts(2);
    // agy hands off prompt #1 with an immediate end_turn while tool-1 is still running.
    peer.prompts[0]!.result.resolve({ stopReason: 'end_turn' });
    let firstSettled = false;
    void first.submission.settled.then(() => {
      firstSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(firstSettled).toBe(false);

    await peer.prompts[1]!.ctx.client.notify('session/update', {
      sessionId: 'native-session',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        status: 'completed',
      },
    });
    await say('MERGED-ANSWER');
    peer.prompts[1]!.result.resolve({ stopReason: 'end_turn' });

    const [outcomeA, outcomeB] = await Promise.all([
      first.submission.settled,
      second.submission.settled,
    ]);
    expect(outcomeA).toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'MERGED-ANSWER' },
    });
    expect(outcomeB).toEqual(outcomeA);
    if (outcomeA.kind === 'completion' && outcomeB.kind === 'completion') {
      expect(outcomeA.completion).toBe(outcomeB.completion);
    }
    expect(events.filter((event) => event.kind === 'turn.result')).toHaveLength(
      1,
    );
  });

  it('handles sequential separate turns independently with distinct results and flushed anonymous messages', async () => {
    const instance = create();
    await instance.start();
    const a = await submitted(instance.submit({ text: 'ONE' }));
    await waitPrompts(1);
    await say('ONE-RESULT');
    peer.prompts[0]!.result.resolve({ stopReason: 'end_turn' });
    await expect(a.submission.settled).resolves.toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'ONE-RESULT' },
    });

    const b = await submitted(instance.submit({ text: 'TWO' }));
    await waitPrompts(2);
    await say('TWO-RESULT');
    peer.prompts[1]!.result.resolve({ stopReason: 'end_turn' });
    await expect(b.submission.settled).resolves.toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'TWO-RESULT' },
    });

    const timeline = events
      .filter(
        (event) =>
          event.kind === 'assistant.message' || event.kind === 'turn.ended',
      )
      .map((event) =>
        event.kind === 'assistant.message'
          ? `message:${event.text}`
          : `ended:${event.status}`,
      );
    expect(timeline).toEqual([
      'message:ONE-RESULT',
      'ended:completed',
      'message:TWO-RESULT',
      'ended:completed',
    ]);
  });

  it.each(['max_tokens', 'max_turn_requests', 'refusal'] as const)(
    'maps %s to a failed native completion and keeps the session usable',
    async (reason) => {
      const instance = create();
      await instance.start();
      const admission = await submitted(instance.submit({ text: 'FAIL' }));
      await waitPrompts(1);
      peer.prompts[0]!.result.resolve({ stopReason: reason });
      const settled = await admission.submission.settled;
      expect(settled.kind).toBe('completion');
      if (settled.kind !== 'completion') throw new Error('expected completion');
      expect(settled.completion).toMatchObject({
        status: 'failed',
        error: expect.objectContaining({
          message: expect.stringContaining(reason),
        }),
      });
      expect(Object.isFrozen(settled.completion)).toBe(true);
      const observed = events.find((event) => event.kind === 'turn.result');
      expect(observed?.kind === 'turn.result' && observed.completion).toBe(
        settled.completion,
      );
      expect(events).toContainEqual(
        expect.objectContaining({ kind: 'turn.ended', status: 'failed' }),
      );

      const next = await submitted(instance.submit({ text: 'AFTER-FAILURE' }));
      await waitPrompts(2);
      await say('recovered');
      peer.prompts[1]!.result.resolve({ stopReason: 'end_turn' });
      await expect(next.submission.settled).resolves.toEqual({
        kind: 'completion',
        completion: { status: 'completed', resultText: 'recovered' },
      });
      expect(
        states.filter(
          (state) => state.kind === 'status' && state.status === 'degraded',
        ),
      ).toEqual([]);
    },
  );

  it('maps cancelled to stopped without inventing a native interruption ID and accepts the next normal turn', async () => {
    const instance = create();
    await instance.start();
    const cancelled = await submitted(instance.submit({ text: 'CANCEL' }));
    await waitPrompts(1);
    await peer.prompts[0]!.ctx.client.notify('session/update', {
      sessionId: 'native-session',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'abandoned-tool',
        name: 'run_command',
        title: 'Abandoned',
        status: 'in_progress',
      },
    });
    peer.prompts[0]!.result.resolve({ stopReason: 'cancelled' });
    await expect(cancelled.submission.settled).resolves.toEqual({
      kind: 'stopped',
    });
    expect(
      events.some(
        (event) =>
          event.kind === 'turn.result' || event.kind === 'turn.interrupted',
      ),
    ).toBe(false);
    expect(events.filter((event) => event.kind === 'turn.ended')).toEqual([
      expect.objectContaining({ status: 'interrupted' }),
    ]);

    const next = await submitted(instance.submit({ text: 'NEXT-NORMAL' }));
    await waitPrompts(2);
    await say('next answer');
    peer.prompts[1]!.result.resolve({ stopReason: 'end_turn' });
    await expect(next.submission.settled).resolves.toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'next answer' },
    });
  });

  it('settles a confirmed cancelled prompt immediately without leaking its pre-write text into a later open prompt', async () => {
    const instance = create();
    await instance.start();
    const first = await submitted(instance.submit({ text: 'CANCEL-A' }));
    await waitPrompts(1);
    await say('A PARTIAL. ');

    const second = await submitted(instance.submit({ text: 'RUNNING-B' }));
    await waitPrompts(2);

    const interrupted = instance.interrupt();
    peer.prompts[0]!.result.resolve({ stopReason: 'cancelled' });
    await expect(interrupted).resolves.toEqual({ status: 'interrupted' });
    await expect(first.submission.settled).resolves.toEqual({
      kind: 'stopped',
    });

    await say('B FINAL.');
    peer.prompts[1]!.result.resolve({ stopReason: 'end_turn' });
    await expect(second.submission.settled).resolves.toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'B FINAL.' },
    });
  });

  it('preserves accumulated assistant text of an open prompt when a concurrent prompt receives refusal', async () => {
    const instance = create();
    await instance.start();
    const first = await submitted(instance.submit({ text: 'OPEN-A' }));
    await waitPrompts(1);
    await say('FIRST HALF');

    const second = await submitted(instance.submit({ text: 'REFUSED-B' }));
    await waitPrompts(2);
    peer.prompts[1]!.result.resolve({ stopReason: 'refusal' });
    await expect(second.submission.settled).resolves.toEqual({
      kind: 'completion',
      completion: {
        status: 'failed',
        error: expect.objectContaining({
          message: expect.stringContaining('refusal'),
        }),
      },
    });

    await say('SECOND HALF');
    peer.prompts[0]!.result.resolve({ stopReason: 'end_turn' });
    await expect(first.submission.settled).resolves.toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'FIRST HALFSECOND HALF' },
    });
    expect(events.filter((event) => event.kind === 'turn.ended')).toEqual([
      expect.objectContaining({ status: 'completed' }),
    ]);
  });

  it('keeps a handed-off predecessor prefix when a later third prompt receives refusal', async () => {
    const instance = create();
    await instance.start();
    const first = await submitted(instance.submit({ text: 'HANDOFF-A' }));
    await waitPrompts(1);
    await say('A prefix. ');

    const second = await submitted(instance.submit({ text: 'HANDOFF-B' }));
    await waitPrompts(2);
    peer.prompts[0]!.result.resolve({ stopReason: 'end_turn' });

    const third = await submitted(instance.submit({ text: 'REFUSED-C' }));
    await waitPrompts(3);
    peer.prompts[2]!.result.resolve({ stopReason: 'refusal' });
    await expect(third.submission.settled).resolves.toEqual({
      kind: 'completion',
      completion: {
        status: 'failed',
        error: expect.objectContaining({
          message: expect.stringContaining('refusal'),
        }),
      },
    });

    await say('B suffix.');
    peer.prompts[1]!.result.resolve({ stopReason: 'end_turn' });
    const [firstResult, secondResult] = await Promise.all([
      first.submission.settled,
      second.submission.settled,
    ]);
    expect(firstResult).toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'A prefix. B suffix.' },
    });
    expect(secondResult).toEqual(firstResult);
    if (firstResult.kind === 'completion' && secondResult.kind === 'completion')
      expect(secondResult.completion).toBe(firstResult.completion);
  });

  it('discards an earlier prompt pre-write text when it fails with RequestError while a later prompt continues', async () => {
    const instance = create();
    await instance.start();
    const first = await submitted(instance.submit({ text: 'ERROR-A' }));
    await waitPrompts(1);
    await say('A only. ');

    const second = await submitted(instance.submit({ text: 'OPEN-B' }));
    await waitPrompts(2);
    peer.prompts[0]!.result.reject(
      new RequestError(-32603, 'A failed with RequestError'),
    );
    await expect(first.submission.settled).resolves.toEqual({
      kind: 'failed',
      error: expect.objectContaining({
        message: expect.stringContaining('A failed with RequestError'),
      }),
    });

    await say('B only.');
    peer.prompts[1]!.result.resolve({ stopReason: 'end_turn' });
    await expect(second.submission.settled).resolves.toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'B only.' },
    });
  });

  it('cancels unexpected permission callbacks instead of auto-allowing', async () => {
    const instance = create();
    await instance.start();
    const result = await peer.connection.client.request(
      'session/request_permission',
      {
        sessionId: 'native-session',
        toolCall: { toolCallId: 'native-tool' },
        options: [
          { optionId: 'permit', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject', name: 'Deny', kind: 'reject_once' },
        ],
      },
    );
    expect(result).toEqual({
      outcome: { outcome: 'cancelled' },
    });
  });

  it('projects native identities and does not mistake context usage for cumulative tokens', async () => {
    const instance = create();
    await instance.start();
    const admission = await submitted(instance.submit({ text: 'ACTIVITY' }));
    await waitPrompts(1);
    const client = peer.prompts[0]!.ctx.client;
    await client.notify('session/update', {
      sessionId: 'native-session',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'native-tool',
        title: 'Run public command',
        name: 'run_command',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { CommandLine: 'printf public' },
      },
    });
    await client.notify('session/update', {
      sessionId: 'native-session',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'native-tool',
        status: 'completed',
      },
    });
    await client.notify('session/update', {
      sessionId: 'native-session',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'native-message',
        content: { type: 'text', text: 'visible' },
      },
    });
    await client.notify('session/update', {
      sessionId: 'native-session',
      update: {
        sessionUpdate: 'compaction_update',
        compactionId: 'native-compaction',
        status: 'completed',
      },
    });
    await client.notify('session/update', {
      sessionId: 'native-session',
      update: { sessionUpdate: 'usage_update', used: 123, size: 4096 },
    });
    peer.prompts[0]!.result.resolve({ stopReason: 'end_turn' });
    await expect(admission.submission.settled).resolves.toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'visible' },
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'assistant.message',
        id: 'native-message',
        text: 'visible',
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'tool.call',
        id: 'native-tool',
        toolName: 'run_command',
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'context.compacted',
        id: 'native-compaction',
      }),
    );
    expect(events.some((event) => event.kind === 'token.usage')).toBe(false);
  });

  it('does not leak pre-tool narration as final assistant text when a tool fails with no post-tool reply', async () => {
    const instance = create();
    await instance.start();
    const admission = await submitted(instance.submit({ text: 'TOOL' }));
    await waitPrompts(1);
    await say('Let me run a command');
    await peer.prompts[0]!.ctx.client.notify('session/update', {
      sessionId: 'native-session',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'native-tool',
        name: 'run_command',
        title: 'Public probe',
        status: 'in_progress',
      },
    });
    await peer.prompts[0]!.ctx.client.notify('session/update', {
      sessionId: 'native-session',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'native-tool',
        status: 'failed',
      },
    });
    peer.prompts[0]!.result.resolve({ stopReason: 'end_turn' });
    await expect(admission.submission.settled).resolves.toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: null },
    });
  });

  it('settles admitted work on transport loss without inventing a result', async () => {
    const instance = create();
    await instance.start();
    const admission = await submitted(instance.submit({ text: 'DISCONNECT' }));
    peer.close();
    await expect(admission.submission.settled).resolves.toEqual({
      kind: 'failed',
      error: expect.any(Error),
    });
    expect(events.some((event) => event.kind === 'turn.result')).toBe(false);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'turn.ended',
        status: 'failed',
        reason: expect.any(String),
      }),
    );
  });

  it('fails handed-off predecessors when the successor prompt rejects with RequestError instead of faking completion', async () => {
    const instance = create();
    await instance.start();
    const first = await submitted(instance.submit({ text: 'HANDOFF-A' }));
    const second = await submitted(instance.submit({ text: 'HANDOFF-B' }));
    await waitPrompts(2);
    peer.prompts[0]!.result.resolve({ stopReason: 'end_turn' });
    peer.prompts[1]!.result.reject(
      new RequestError(-32603, 'native request failed after handoff'),
    );
    await expect(first.submission.settled).resolves.toEqual({
      kind: 'failed',
      error: expect.objectContaining({ code: -32603 }),
    });
    await expect(second.submission.settled).resolves.toEqual({
      kind: 'failed',
      error: expect.objectContaining({ code: -32603 }),
    });
    expect(events.some((event) => event.kind === 'turn.result')).toBe(false);
    expect(events.filter((event) => event.kind === 'turn.ended')).toEqual([
      expect.objectContaining({
        status: 'failed',
        reason: expect.stringContaining('native request failed after handoff'),
      }),
    ]);
  });

  it('settles a second prompt rejected during a native permission request without failing the active first prompt', async () => {
    const instance = create();
    await instance.start();
    const first = await submitted(instance.submit({ text: 'PERMISSION-A' }));
    const second = await submitted(instance.submit({ text: 'PERMISSION-B' }));
    await waitPrompts(2);
    peer.prompts[1]!.result.reject(
      new RequestError(
        -32603,
        'The running prompt is waiting for a permission answer',
      ),
    );
    await expect(second.submission.settled).resolves.toEqual({
      kind: 'failed',
      error: expect.objectContaining({ code: -32603 }),
    });
    expect(events.some((event) => event.kind === 'turn.ended')).toBe(false);

    await say('pre-tool text');
    await peer.prompts[0]!.ctx.client.notify('session/update', {
      sessionId: 'native-session',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'native-tool',
        name: 'run_command',
        title: 'Public probe',
        status: 'in_progress',
      },
    });
    await peer.prompts[0]!.ctx.client.notify('session/update', {
      sessionId: 'native-session',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'native-tool',
        status: 'failed',
      },
    });
    peer.prompts[0]!.result.resolve({ stopReason: 'end_turn' });
    await expect(first.submission.settled).resolves.toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: null },
    });
    expect(events.filter((event) => event.kind === 'turn.result')).toHaveLength(
      1,
    );
  });

  it('degrades stalled turns that produce no wire progress after the idle timeout and resets the timer on updates', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const instance = create();
    await instance.start();
    const admission = await submitted(instance.submit({ text: 'STALLED' }));
    await waitPrompts(1);

    // Wire activity resets the inactivity watchdog.
    vi.advanceTimersByTime(ACP_TURN_IDLE_TIMEOUT_MS - 1_000);
    await peer.prompts[0]!.ctx.client.notify('session/update', {
      sessionId: 'native-session',
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'still alive' },
      },
    });
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: 'assistant.reasoning',
          text: 'still alive',
        }),
      ),
    );

    vi.advanceTimersByTime(ACP_TURN_IDLE_TIMEOUT_MS - 1_000);
    expect(
      states.some(
        (state) => state.kind === 'status' && state.status === 'degraded',
      ),
    ).toBe(false);

    // After a full idle window with no wire updates, the watchdog triggers transportLost().
    vi.advanceTimersByTime(1_000);
    await expect(admission.submission.settled).resolves.toEqual({
      kind: 'failed',
      error: expect.objectContaining({
        message: expect.stringContaining('timed out'),
      }),
    });
    await vi.waitFor(() =>
      expect(states).toContainEqual(
        expect.objectContaining({ kind: 'status', status: 'degraded' }),
      ),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'turn.ended',
        status: 'failed',
        reason: expect.stringContaining('timed out'),
      }),
    );
  });

  it('does not postpone the inactivity watchdog on periodic local submits when no wire progress arrives', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const instance = create();
    await instance.start();
    const first = await submitted(instance.submit({ text: 'STALLED-1' }));
    await waitPrompts(1);

    // Periodic local submits (e.g. cron) with zero inbound wire frames must not
    // reset the watchdog indefinitely.
    vi.advanceTimersByTime(ACP_TURN_IDLE_TIMEOUT_MS / 2);
    const second = await submitted(instance.submit({ text: 'STALLED-2' }));
    await waitPrompts(2);
    vi.advanceTimersByTime(ACP_TURN_IDLE_TIMEOUT_MS / 2);

    await expect(first.submission.settled).resolves.toEqual({
      kind: 'failed',
      error: expect.objectContaining({
        message: expect.stringContaining('timed out'),
      }),
    });
    await expect(second.submission.settled).resolves.toEqual({
      kind: 'failed',
      error: expect.objectContaining({
        message: expect.stringContaining('timed out'),
      }),
    });
    await vi.waitFor(() =>
      expect(states).toContainEqual(
        expect.objectContaining({ kind: 'status', status: 'degraded' }),
      ),
    );
  });

  it('stops a pending admitted submission and rejects later admissions', async () => {
    const instance = create();
    await instance.start();
    const admission = await submitted(instance.submit({ text: 'PENDING' }));
    await instance.stop();
    await expect(admission.submission.settled).resolves.toEqual({
      kind: 'stopped',
    });
    await expect(instance.submit({ text: 'LATE' })).resolves.toEqual({
      status: 'stopped',
    });
  });

  it('stops a child when stop races session creation', async () => {
    peer.holdNew = deferred<void>();
    const instance = create();
    const starting = instance.start();
    const rejected = expect(starting).rejects.toThrow();
    await vi.waitFor(() => expect(peer.newCount).toBe(1));
    await instance.stop();
    await rejected;
    await expect(instance.submit({ text: 'late' })).resolves.toEqual({
      status: 'stopped',
    });
  });

  it('fences and stops the child when the session state lease is revoked', async () => {
    failState = 'session';
    const instance = create();
    await expect(instance.start()).rejects.toThrow('state lease revoked');
    await expect(instance.submit({ text: 'late' })).resolves.toEqual({
      status: 'stopped',
    });
    await instance.stop();
  });

  it('closes open reasoning before turn.ended on stop', async () => {
    const instance = create();
    await instance.start();
    const admission = await submitted(instance.submit({ text: 'REASON' }));
    await waitPrompts(1);
    const client = peer.prompts[0]!.ctx.client;
    await client.notify('session/update', {
      sessionId: 'native-session',
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'working...' },
      },
    });
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: 'assistant.reasoning',
          status: 'streaming',
          text: 'working...',
        }),
      ),
    );
    await instance.stop();
    await expect(admission.submission.settled).resolves.toEqual({
      kind: 'stopped',
    });
    const completedAt = events.findIndex(
      (event) =>
        event.kind === 'assistant.reasoning' && event.status === 'completed',
    );
    const endedAt = events.findIndex((event) => event.kind === 'turn.ended');
    expect(completedAt).toBeGreaterThan(-1);
    expect(endedAt).toBeGreaterThan(completedAt);
  });

  it('closes open reasoning before turn.ended on transport loss', async () => {
    const instance = create();
    await instance.start();
    const admission = await submitted(instance.submit({ text: 'DROP-REASON' }));
    await waitPrompts(1);
    const client = peer.prompts[0]!.ctx.client;
    await client.notify('session/update', {
      sessionId: 'native-session',
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'mid-thought' },
      },
    });
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: 'assistant.reasoning',
          status: 'streaming',
          text: 'mid-thought',
        }),
      ),
    );
    peer.close();
    await expect(admission.submission.settled).resolves.toEqual({
      kind: 'failed',
      error: expect.any(Error),
    });
    const completedAt = events.findIndex(
      (event) =>
        event.kind === 'assistant.reasoning' && event.status === 'completed',
    );
    const endedAt = events.findIndex((event) => event.kind === 'turn.ended');
    expect(completedAt).toBeGreaterThan(-1);
    expect(endedAt).toBeGreaterThan(completedAt);
  });

  it('does not emit token.usage when PromptResponse carries per-turn usage', async () => {
    const instance = create();
    await instance.start();
    const admission = await submitted(instance.submit({ text: 'USAGE-WIRE' }));
    await waitPrompts(1);
    await say('usage answer');
    peer.prompts[0]!.result.resolve({
      stopReason: 'end_turn',
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    } as PromptResponse);
    await expect(admission.submission.settled).resolves.toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'usage answer' },
    });
    expect(events.some((event) => event.kind === 'token.usage')).toBe(false);
  });

  it('settles a turn normally after a non-zero run_command exit_code', async () => {
    const instance = create();
    await instance.start();
    const admission = await submitted(instance.submit({ text: 'CMD-FAIL' }));
    await waitPrompts(1);
    const client = peer.prompts[0]!.ctx.client;
    await client.notify('session/update', {
      sessionId: 'native-session',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'exit-1-call',
        name: 'run_command',
        title: 'exit 1',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { CommandLine: 'exit 1', toolSummary: 'Exit non-zero' },
      },
    });
    await client.notify('session/update', {
      sessionId: 'native-session',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'exit-1-call',
        status: 'completed',
        rawOutput: { output: 'Command exited with code 1.', exit_code: 1 },
        content: [
          {
            type: 'content',
            content: { type: 'text', text: 'Command exited with code 1.' },
          },
        ],
      },
    });
    await say('Handled exit 1');
    peer.prompts[0]!.result.resolve({ stopReason: 'end_turn' });
    await expect(admission.submission.settled).resolves.toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'Handled exit 1' },
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'tool.call',
        id: 'exit-1-call',
        action: 'run',
        summary: 'Exit non-zero',
        status: 'failed',
        result: 'Command exited with code 1.',
        error: 'Command exited with code 1.',
      }),
    );
    expect(events.some((event) => event.kind === 'token.usage')).toBe(false);
  });
});

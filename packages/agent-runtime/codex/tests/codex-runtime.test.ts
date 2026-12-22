/**
 * Behavioral coverage for the Codex `AgentRuntime` handle (start/submit/stop)
 * and the `AgentRuntimeProvider` facade that builds it, against a fake
 * app-server transport (see tests/helpers/codex-runtime-fakes.ts).
 *
 * Scope (Stage 9 coverage cell B, node codex-adapter):
 *   - replacement vs append system-prompt mapping onto Codex's
 *     baseInstructions/developerInstructions (fresh + resumed + resume-fallback)
 *   - start() continuity reporting and the durable-publish-before-resolve fence
 *   - the state sink's call-receipt ordering and lease-revocation error shape
 *   - stop() fencing input synchronously and converging a racing start
 *   - submit()/settlement (completed, failed, internal/protocol failure, stopped)
 *   - outputSchema bound once at create time and reapplied per native turn
 *   - MCP server list passthrough (exact, unmutated) into the rendered config
 *   - the provider's public surface staying the neutral AgentRuntimeProvider
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CodexRuntime } from '../src/runtime.js';
import { createCodexAgentRuntimeProvider } from '../src/provider.js';
import { codexMcpServerArgs } from '../src/mcp-config.js';
import { compileCodexOutputSchema } from '../src/output-schema-codec.js';
import { defaultDispatcherCodexConfig } from '../src/config.js';
import type { CodexRuntimeDeps } from '../src/runtime-deps.js';
import { CodexProcess, type CodexProcessOptions } from '../src/supervisor.js';
import { CodexRpcClient } from '../src/rpc.js';
import {
  FakeCodexProcess,
  FakeCodexRpcClient,
  FAKE_PATHS,
  RecordingStateSink,
  noopStateSink,
  waitFor,
} from './helpers/codex-runtime-fakes.js';
import type {
  AgentRuntimeProvider,
  AgentRuntimeCreateContext,
  DreamuxLogger,
  AgentRuntimeEvent,
  AgentRuntimeIdentity,
  AgentRuntimeMcpServer,
  RuntimeActivity,
  RuntimeAdmission,
  RuntimeCompletion,
  RuntimeSubmission,
} from '@excitedjs/dreamux-types';

vi.mock('../src/rpc.js', () => ({ CodexRpcClient: vi.fn() }));
vi.mock('../src/supervisor.js', () => ({ CodexProcess: vi.fn() }));
beforeEach(() => {
  vi.mocked(CodexRpcClient).mockReset();
  vi.mocked(CodexProcess).mockReset();
});
const logger: DreamuxLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  trace() {},
  child: () => logger,
};
type NativeTurnEnd = Extract<RuntimeActivity, { kind: 'turn.ended' }>;

function identity(
  sessionId: string | null,
  runtimeId = 'agent-1',
): AgentRuntimeIdentity {
  return { runtimeId, sessionId };
}

function makeDeps(
  overrides: Partial<CodexRuntimeDeps> & {
    process?: FakeCodexProcess;
    client?: FakeCodexRpcClient;
  } = {},
): {
  deps: CodexRuntimeDeps;
  process: FakeCodexProcess;
  client: FakeCodexRpcClient;
} {
  const {
    process: suppliedProcess,
    client: suppliedClient,
    ...runtimeOverrides
  } = overrides;
  const process = suppliedProcess ?? new FakeCodexProcess();
  const client = suppliedClient ?? new FakeCodexRpcClient();
  vi.mocked(CodexProcess).mockImplementation(
    () => process as unknown as CodexProcess,
  );
  vi.mocked(CodexRpcClient).mockImplementation(
    () => client as unknown as CodexRpcClient,
  );
  const deps: CodexRuntimeDeps = {
    cwd: '/fake/cwd',
    state: noopStateSink(),

    events: () => undefined,
    codec: null,
    paths: FAKE_PATHS,
    skillSources: [],
    codexBinPath: '/fake/codex',
    extraArgs: [],
    logger,
    ...runtimeOverrides,
  };
  return { deps, process, client };
}

function requireSubmitted(admission: RuntimeAdmission): RuntimeSubmission {
  if (admission.status !== 'submitted') {
    throw new Error(
      `expected submitted admission, got ${admission.status}: ${JSON.stringify(admission)}`,
    );
  }
  return admission.submission;
}

describe('CodexRuntime start() continuity', () => {
  it('starts without allocating a Unix socket even when runtimeSocketDirs exceed sun_path', async () => {
    const { deps } = makeDeps({
      paths: {
        ...FAKE_PATHS,
        runtimeSocketDirs: () => ['/tmp/' + 'long-directory/'.repeat(20)],
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    try {
      await expect(runtime.start()).resolves.toEqual({ continuity: 'fresh' });
      expect(vi.mocked(CodexProcess)).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: deps.cwd,
          stderrLogPath: expect.stringContaining('codex-app-server'),
        }),
      );
    } finally {
      await runtime.stop();
    }
  });

  it('reports fresh continuity and calls thread/start when there is no prior session', async () => {
    const { deps, client } = makeDeps();
    const runtime = new CodexRuntime(identity(null), deps);

    const outcome = await runtime.start();

    expect(outcome).toEqual({ continuity: 'fresh' });
    expect(client.methods).toEqual(['initialize', 'thread/start']);
    await runtime.stop();
  });

  it('reports resumed continuity and calls thread/resume when a prior session exists', async () => {
    const { deps, client } = makeDeps();
    const runtime = new CodexRuntime(identity('thread-existing'), deps);

    const outcome = await runtime.start();

    expect(outcome).toEqual({ continuity: 'resumed' });
    expect(client.methods).toEqual(['initialize', 'thread/resume']);
    const resumeRequest = client.requests.find(
      (r) => r.method === 'thread/resume',
    );
    expect((resumeRequest?.params as { threadId: string }).threadId).toBe(
      'thread-existing',
    );
    await runtime.stop();
  });

  it('rejects loudly instead of silently starting fresh when a first-start resume fails', async () => {
    const client = new FakeCodexRpcClient({
      failResumeWith: new Error('native session gone'),
    });
    const { deps } = makeDeps({ client });
    const runtime = new CodexRuntime(identity('thread-lost'), deps);

    await expect(runtime.start()).rejects.toThrow(/could not restore session/);
    // Never a silent fallback to a fresh thread on the FIRST start.
    expect(client.methods).toEqual(['initialize', 'thread/resume']);
    expect(client.methods).not.toContain('thread/start');
  });
});

describe('CodexRuntime native session titles', () => {
  it.each([null, 'existing-thread'])(
    'observes only usable titles for its own thread (prior session: %s)',
    async (sessionId) => {
      const state = new RecordingStateSink();
      const events: AgentRuntimeEvent[] = [];
      const { deps, client } = makeDeps({
        state,
        events: (event) => events.push(event),
      });
      const runtime = new CodexRuntime(identity(sessionId), deps);
      await runtime.start();
      const threadId = sessionId ?? 'fresh-thread-1';
      const before = [...state.updates];

      client.emitThreadNameUpdated('foreign-thread', 'Another Team');
      client.emitThreadNameUpdated(threadId);
      for (const title of [null, '', ' \n\t '])
        client.emitThreadNameUpdated(threadId, title);
      expect(events).toEqual([]);

      client.emitThreadNameUpdated(threadId, 'Review release readiness');
      client.emitThreadNameUpdated(threadId, 'Ship the release');
      expect(events).toEqual([
        { kind: 'session.title.changed', title: 'Review release readiness' },
        { kind: 'session.title.changed', title: 'Ship the release' },
      ]);
      expect(state.updates).toEqual(before);
      expect(client.methods).not.toContain('turn/start');
      // The observation does not require a state write or delay later work.
      const submission = requireSubmitted(
        await runtime.submit({ text: 'More work' }),
      );
      await submission.settled;
      await runtime.stop();
    },
  );
});

describe('CodexRuntime developerInstructions re-supply', () => {
  const append = ['TeamLeader identity fragment'];

  it('re-sends developerInstructions on a fresh thread/start', async () => {
    const { deps, client } = makeDeps({ systemPromptAppend: append });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const start = client.requests.find((r) => r.method === 'thread/start');
    expect(start?.params).toMatchObject({
      developerInstructions: expect.stringContaining(
        'TeamLeader identity fragment',
      ),
    });
    await runtime.stop();
  });

  it('re-sends developerInstructions on thread/resume — Codex does not persist them', async () => {
    const { deps, client } = makeDeps({ systemPromptAppend: append });
    const runtime = new CodexRuntime(identity('thread-1'), deps);
    await runtime.start();

    const resume = client.requests.find((r) => r.method === 'thread/resume');
    expect(resume?.params).toMatchObject({
      developerInstructions: expect.stringContaining(
        'TeamLeader identity fragment',
      ),
    });
    await runtime.stop();
  });

  it('uses baseInstructions for replace and never also sends developerInstructions', async () => {
    const { deps, client } = makeDeps({
      systemPromptReplace: 'complete replacement prompt',
      // A provider constructing deps by hand could (incorrectly) set both;
      // codexThreadInstructions() must still prefer
      // replace and drop append — this is the two-slot resolution this
      // package owns (see codexSystemPromptReplace/Append in provider.ts).
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const start = client.requests.find((r) => r.method === 'thread/start');
    expect(start?.params).toMatchObject({
      baseInstructions: 'complete replacement prompt',
    });
    expect(start?.params).not.toHaveProperty('developerInstructions');
    await runtime.stop();
  });

  it('marks degraded on child exit without restarting internally or silently falling back to a fresh thread', async () => {
    const client1 = new FakeCodexRpcClient({ freshThreadId: 'thread-A' });
    const process1 = new FakeCodexProcess();
    let processCount = 0;

    const state = new RecordingStateSink();
    vi.mocked(CodexProcess).mockImplementation(() => {
      processCount += 1;
      return process1 as unknown as CodexProcess;
    });
    vi.mocked(CodexRpcClient).mockImplementation(
      () => client1 as unknown as CodexRpcClient,
    );
    const deps: CodexRuntimeDeps = {
      cwd: '/fake/cwd',
      state,
      events: () => undefined,
      codec: null,
      paths: FAKE_PATHS,
      skillSources: [],
      codexBinPath: '/fake/codex',
      extraArgs: [],
      logger,
      systemPromptAppend: append,
    };
    const runtime = new CodexRuntime(identity(null), deps);
    const outcome = await runtime.start();
    expect(outcome.continuity).toBe('fresh');
    expect(client1.methods).toEqual(['initialize', 'thread/start']);

    // Simulate the app-server child dying: runtime tears down and publishes
    // degraded without spawning a replacement inside the same instance.
    process1.simulateExit({ code: null, signal: 'SIGKILL' });
    await waitFor(() =>
      state.updates.some((u) => u.kind === 'status' && u.status === 'degraded'),
    );
    expect(processCount).toBe(1);
    expect(state.updates.some((u) => u.kind === 'session_lost')).toBe(false);
    await expect(
      runtime.submit({ text: 'after crash' }),
    ).resolves.toMatchObject({
      status: 'failed',
      error: expect.objectContaining({
        message: 'codex runtime is not ready',
      }),
    });

    await runtime.stop();
  });

  it('rejects start() without publishing ready when transport drops while session publication is pending', async () => {
    const state = new RecordingStateSink();
    let releaseSession!: () => void;
    const sessionGate = new Promise<void>((resolve) => {
      releaseSession = resolve;
    });
    let markSessionArrived!: () => void;
    const sessionArrived = new Promise<void>((resolve) => {
      markSessionArrived = resolve;
    });
    const origPublish = state.publish.bind(state);
    state.publish = async (update) => {
      if (update.kind === 'session') {
        markSessionArrived();
        await sessionGate;
      }
      return origPublish(update);
    };
    const client = new FakeCodexRpcClient();
    const process = new FakeCodexProcess();
    const { deps } = makeDeps({ state, client, process });
    const runtime = new CodexRuntime(identity('thread-existing'), deps);

    const starting = runtime.start();
    await sessionArrived;

    // Transport drops before durable session publication finishes.
    client.emitClose(new Error('stdout closed'));
    await waitFor(() =>
      state.updates.some((u) => u.kind === 'status' && u.status === 'degraded'),
    );

    releaseSession();
    await expect(starting).rejects.toThrow();
    expect(
      state.updates.some((u) => u.kind === 'status' && u.status === 'ready'),
    ).toBe(false);
    await runtime.stop();
  });

  it('single-flights transport-loss teardown with stop() so turn.ended is emitted once', async () => {
    const state = new RecordingStateSink();
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const process = new FakeCodexProcess();
    let releaseReap!: () => void;
    const reapGate = new Promise<void>((resolve) => {
      releaseReap = resolve;
    });
    const origReap = process.reap.bind(process);
    process.reap = async () => {
      await reapGate;
      return origReap();
    };
    const nativeEnds: NativeTurnEnd[] = [];
    const { deps } = makeDeps({
      state,
      client,
      process,
      events: (event) => {
        if (event.kind === 'turn.ended') nativeEnds.push(event);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();
    const admission = requireSubmitted(await runtime.submit({ text: 'work' }));
    void admission.settled.catch(() => undefined);

    // Transport drops and starts teardown; stop() arrives while reap is still pending.
    client.emitClose(new Error('EOF'));
    const stopping = runtime.stop();
    releaseReap();
    await stopping;

    expect(nativeEnds).toHaveLength(1);
    expect(nativeEnds[0]!.status).toBe('failed');
    expect(nativeEnds[0]!.reason).toContain('EOF');
  });

  it('treats turn/completed with status=failed and null error as a failed turn', async () => {
    const client = new FakeCodexRpcClient({
      autoComplete: false,
      freshThreadId: 'thr-fail-null',
      scriptedTurnIds: ['turn-fail-null'],
    });
    const nativeEnds: NativeTurnEnd[] = [];
    const { deps } = makeDeps({
      client,
      events: (event) => {
        if (event.kind === 'turn.ended') nativeEnds.push(event);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();
    const admission = requireSubmitted(await runtime.submit({ text: 'work' }));

    client.emit({
      method: 'turn/completed',
      params: {
        threadId: 'thr-fail-null',
        turn: {
          id: 'turn-fail-null',
          items: [],
          status: 'failed',
          error: null,
        },
      },
    });

    const settled = await admission.settled;
    expect(settled.kind).toBe('completion');
    if (settled.kind === 'completion') {
      expect(settled.completion.status).toBe('failed');
    }
    expect(nativeEnds).toEqual([
      expect.objectContaining({
        status: 'failed',
        reason: 'codex turn failed',
      }),
    ]);
    await runtime.stop();
  });

  it('emits no turn.ended when rolling back a failed start after TurnManager construction', async () => {
    const state = new RecordingStateSink();
    const origPublish = state.publish.bind(state);
    state.publish = async (update) => {
      if (update.kind === 'status' && update.status === 'ready') {
        throw new Error('ready write failed');
      }
      return origPublish(update);
    };
    const nativeEnds: NativeTurnEnd[] = [];
    const { deps } = makeDeps({
      state,
      events: (event) => {
        if (event.kind === 'turn.ended') nativeEnds.push(event);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await expect(runtime.start()).rejects.toThrow('ready write failed');
    expect(nativeEnds).toEqual([]);
  });

  it('settles a late turn/start ACK as failed (not stopped) when EOF raced admission', async () => {
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const nativeEnds: NativeTurnEnd[] = [];
    const { deps } = makeDeps({
      client,
      events: (event) => {
        if (event.kind === 'turn.ended') nativeEnds.push(event);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();
    client.block('turn/start');
    const pendingAdmission = runtime.submit({ text: 'racing eof' });
    await waitFor(() => client.methods.includes('turn/start'));

    // ACK resolves and queues submit()'s continuation microtask, then EOF
    // fires synchronously in the same tick before bindSubmission runs.
    client.release('turn/start', { turn: { id: 'turn-late-ack' } });
    client.emitClose(new Error('EOF during turn/start'));

    const admission = requireSubmitted(await pendingAdmission);
    const settled = await admission.settled;
    expect(settled).toEqual({
      kind: 'failed',
      error: expect.objectContaining({
        message: expect.stringContaining('EOF during turn/start'),
      }),
    });
    expect(nativeEnds).toEqual([
      expect.objectContaining({
        status: 'failed',
        reason: expect.stringContaining('EOF during turn/start'),
      }),
    ]);
    await runtime.stop();
  });
});

describe('CodexRuntime state sink ordering and durability', () => {
  it('publishes status/session/status in call-receipt order for a fresh start', async () => {
    const state = new RecordingStateSink();
    const { deps } = makeDeps({ state });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    expect(state.updates.map((u) => u.kind)).toEqual([
      'status',
      'session',
      'status',
    ]);
    expect(state.updates[0]).toMatchObject({
      kind: 'status',
      status: 'starting',
    });
    expect(state.updates[2]).toMatchObject({ kind: 'status', status: 'ready' });
    await runtime.stop();
  });

  it('does not resolve start() until the ready publish durably lands', async () => {
    const state = new RecordingStateSink();
    state.gateNext((u) => u.kind === 'status' && u.status === 'ready');
    const { deps } = makeDeps({ state });
    const runtime = new CodexRuntime(identity(null), deps);

    const starting = runtime.start();
    let resolved = false;
    void starting.then(() => {
      resolved = true;
    });

    // Give every microtask a chance to run; the gate is still held closed.
    await new Promise((r) => setTimeout(r, 20));
    expect(resolved).toBe(false);

    state.releaseGate();
    await starting;
    expect(resolved).toBe(true);
  });

  it('rejects start() with the lease-revoked error shape when the state sink revokes the lease', async () => {
    const state = new RecordingStateSink();
    const revoked = Object.assign(new Error('lease revoked'), {
      name: 'AgentRuntimeStateLeaseRevokedError',
    });
    // Revoke on the SESSION publish (after the native process/client already
    // exist), not the first 'starting' status publish — otherwise there is no
    // native child yet for the fence's teardown to reap, and this test would
    // be unable to observe the fence actually terminating anything.
    state.rejectWhen((u) => u.kind === 'session', revoked);
    const { deps, process } = makeDeps({ state });
    const runtime = new CodexRuntime(identity(null), deps);

    let caught: unknown;
    try {
      await runtime.start();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    // Callers branch on error.name, never instanceof, per the declaration-only
    // AgentRuntimeStateLeaseRevokedError contract.
    expect((caught as Error).name).toBe('AgentRuntimeStateLeaseRevokedError');
    // A revoked lease is terminal: the native child must have been torn down.
    await waitFor(() => process.reapCalls >= 1);
  });
});

describe('CodexRuntime stop() semantics', () => {
  it('fences new input synchronously: submit() right after stop() reports stopped', async () => {
    const { deps } = makeDeps();
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const stopping = runtime.stop();
    // No await between stop() and submit(): stop() must have fenced input
    // synchronously within its own call, before any microtask runs.
    const admission = await runtime.submit({ text: 'too late' });
    expect(admission).toEqual({ status: 'stopped' });
    await stopping;
  });

  it('stops the runtime that appears later when stop races a still-pending start, and rolls back ownership', async () => {
    const process = new FakeCodexProcess({ deferStart: true });
    const { deps } = makeDeps({ process });
    const runtime = new CodexRuntime(identity(null), deps);

    const starting = runtime.start();
    const startFailure = expect(starting).rejects.toThrow(/stopping/);
    await waitFor(() => process.startCalls === 1);

    const stopping = runtime.stop();
    await stopping;
    expect(process.reapCalls).toBe(1);

    // Only now let the deferred native start "complete" — it must not escape
    // and leave a live process the runtime lost track of.
    process.release();
    await startFailure;
    expect(process.reapCalls).toBe(1);

    // A runtime that proved itself stopped must refuse a second start.
    await expect(runtime.start()).rejects.toThrow(/stopped/);
  });

  it('rolls back all partial ownership when the native process fails to start', async () => {
    const process = new FakeCodexProcess({
      failStartWith: new Error('spawn failed'),
    });
    const { deps } = makeDeps({ process });
    const runtime = new CodexRuntime(identity(null), deps);

    await expect(runtime.start()).rejects.toThrow('spawn failed');
    expect(process.reapCalls).toBeGreaterThanOrEqual(1);

    // The failed attempt must not have left an unterminated process behind —
    // a fresh start attempt must be able to create a brand new process.
    const retryProcess = new FakeCodexProcess();
    const retryClient = new FakeCodexRpcClient();
    const { deps: retryDeps } = makeDeps({
      process: retryProcess,
      client: retryClient,
    });
    const retryRuntime = new CodexRuntime(identity(null), retryDeps);
    await expect(retryRuntime.start()).resolves.toMatchObject({
      continuity: 'fresh',
    });
    await retryRuntime.stop();
  });

  it('converges an admission whose turn/start is still in flight when stop() lands', async () => {
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({ client });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    client.block('turn/start');
    const admitting = runtime.submit({ text: 'racing stop' });
    await waitFor(() => client.hasBlocked('turn/start'));

    const stopping = runtime.stop();
    // The real CodexRpcClient rejects in-flight requests when its socket
    // closes (see stopRuntime, which closes the client before tearing down
    // the process); the fake mirrors that in close(). Both stop() and the
    // in-flight admission must resolve, not hang.
    await stopping;
    const admission = await admitting;
    expect(admission.status).not.toBe('submitted');
  });
});

describe('CodexRuntime submit() and settlement', () => {
  it('interrupts the tracked native turn and reports idle when none is running', async () => {
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({ client });
    const runtime = new CodexRuntime(identity(null), deps);
    await expect(runtime.interrupt()).resolves.toEqual({ status: 'idle' });
    await runtime.start();

    await expect(runtime.interrupt()).resolves.toEqual({ status: 'idle' });
    const submission = requireSubmitted(await runtime.submit({ text: 'work' }));
    await expect(runtime.interrupt()).resolves.toEqual({
      status: 'interrupted',
    });
    expect(
      client.requests.find((request) => request.method === 'turn/interrupt'),
    ).toMatchObject({
      params: { threadId: 'fresh-thread-1', turnId: 'turn-1' },
    });

    client.emitCompleted('fresh-thread-1', 'turn-1', 'done');
    await submission.settled;
    await runtime.stop();
  });

  it('marks an interrupted turn on the card and ends it interrupted', async () => {
    // codex answers an accepted `turn/interrupt` with an ordinary
    // `turn/completed` — `status: "interrupted"`, `error: null`, no items
    // (measured, codex-cli 0.153.4). Both facts the card shows come off that
    // status: without the marker the turn would look answered, and without the
    // end status the Feishu COT would render 任务已完成 rather than 任务中断.
    const activity: RuntimeActivity[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      events: (fact) => {
        if (
          fact.kind === 'turn.result' ||
          fact.kind === 'session.title.changed'
        )
          return;
        activity.push(fact);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const submission = requireSubmitted(await runtime.submit({ text: 'work' }));
    await expect(runtime.interrupt()).resolves.toEqual({
      status: 'interrupted',
    });
    client.emitTurnInterrupted('fresh-thread-1', 'turn-1');
    await submission.settled;

    expect(activity).toEqual([
      {
        kind: 'turn.interrupted',
        occurredAt: expect.any(Number),
        id: 'turn-1',
      },
      {
        kind: 'turn.ended',
        occurredAt: expect.any(Number),
        status: 'interrupted',
        reason: null,
      },
    ]);
    await runtime.stop();
  });

  it('leaves a turn codex answered unmarked and completed', async () => {
    // The status is the whole discriminator, so the ordinary terminal must not
    // reach either branch: nothing but `interrupted` puts the marker on the
    // card or changes the end codex reports.
    const activity: RuntimeActivity[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      events: (fact) => {
        if (
          fact.kind === 'turn.result' ||
          fact.kind === 'session.title.changed'
        )
          return;
        activity.push(fact);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const submission = requireSubmitted(await runtime.submit({ text: 'work' }));
    client.emitCompleted('fresh-thread-1', 'turn-1', 'done');
    await submission.settled;

    expect(activity.map((fact) => fact.kind)).toEqual([
      'assistant.message',
      'turn.ended',
    ]);
    expect(activity[0]).toEqual({
      kind: 'assistant.message',
      occurredAt: expect.any(Number),
      id: 'item-turn-1',
      text: 'done',
    });
    expect(activity[1]).toMatchObject({ status: 'completed', reason: null });
    await runtime.stop();
  });

  it('interrupts the most recently started turn when two native turns are open', async () => {
    const client = new FakeCodexRpcClient({
      autoComplete: false,
      scriptedTurnIds: ['turn-older', 'turn-newer'],
    });
    const { deps } = makeDeps({ client });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    requireSubmitted(await runtime.submit({ text: 'first' }));
    requireSubmitted(await runtime.submit({ text: 'second' }));
    await expect(runtime.interrupt()).resolves.toEqual({
      status: 'interrupted',
    });

    expect(
      client.requests.filter((request) => request.method === 'turn/interrupt'),
    ).toEqual([
      expect.objectContaining({
        params: { threadId: 'fresh-thread-1', turnId: 'turn-newer' },
      }),
    ]);
    client.emitCompleted('fresh-thread-1', 'turn-older', 'first done');
    client.emitCompleted('fresh-thread-1', 'turn-newer', 'second done');
    await runtime.stop();
  });

  it('admits a second submit during an active turn without waiting for the first (non-blocking mid-turn submit)', async () => {
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({ client });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const first = requireSubmitted(await runtime.submit({ text: 'first' }));
    const second = requireSubmitted(await runtime.submit({ text: 'second' }));
    // Both admitted onto the wire without either settling first.
    expect(client.methods.filter((m) => m === 'turn/start')).toHaveLength(2);

    const threadId =
      (
        client.requests.find((r) => r.method === 'thread/start')!
          .params as never as { threadId?: string }
      ).threadId ?? 'fresh-thread-1';
    client.emitCompleted(threadId, 'turn-1', 'first result');
    client.emitCompleted(threadId, 'turn-2', 'second result');

    const firstSettlement = await first.settled;
    const secondSettlement = await second.settled;
    expect(firstSettlement).toMatchObject({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'first result' },
    });
    expect(secondSettlement).toMatchObject({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'second result' },
    });
    await runtime.stop();
  });

  it('represents native folding faithfully: two submissions folded onto the SAME native turn settle with one shared completion', async () => {
    // Codex is allowed to fold a mid-turn submit into the already-active
    // native turn instead of opening a new one — both requests still cross
    // the wire (turn/start called twice, non-blocking admission), but the
    // native app-server answers both with the SAME turn id, and a single
    // turn/completed notification must settle both submissions identically.
    const client = new FakeCodexRpcClient({
      autoComplete: false,
      scriptedTurnIds: ['turn-folded', 'turn-folded'],
    });
    const { deps } = makeDeps({ client });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const first = requireSubmitted(await runtime.submit({ text: 'first' }));
    const second = requireSubmitted(
      await runtime.submit({ text: 'folded in' }),
    );
    expect(client.methods.filter((m) => m === 'turn/start')).toHaveLength(2);

    client.emitCompleted('fresh-thread-1', 'turn-folded', 'shared result');

    const firstSettlement = await first.settled;
    const secondSettlement = await second.settled;
    expect(firstSettlement.kind).toBe('completion');
    expect(secondSettlement.kind).toBe('completion');
    if (
      firstSettlement.kind === 'completion' &&
      secondSettlement.kind === 'completion'
    ) {
      // Same completion object, not merely equal values: both members of a
      // folded native turn share one settlement fact.
      expect(secondSettlement.completion).toBe(firstSettlement.completion);
      expect(firstSettlement.completion).toMatchObject({
        status: 'completed',
        resultText: 'shared result',
      });
    }
    await runtime.stop();
  });

  it('settles a failed native turn as a failed completion', async () => {
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({ client });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const submission = requireSubmitted(
      await runtime.submit({ text: 'do the thing' }),
    );
    client.emitTurnFailed('fresh-thread-1', 'turn-1', 'model refused');

    const settlement = await submission.settled;
    expect(settlement.kind).toBe('completion');
    if (settlement.kind === 'completion') {
      expect(settlement.completion.status).toBe('failed');
      if (settlement.completion.status === 'failed') {
        expect(settlement.completion.error.message).toContain('model refused');
      }
    }
    await runtime.stop();
  });

  it('settles every in-flight submission as failed on an internal (unscoped) protocol failure', async () => {
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({ client });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const submission = requireSubmitted(await runtime.submit({ text: 'work' }));
    client.emitUnscopedError('fresh-thread-1', 'codex daemon internal error');

    const settlement = await submission.settled;
    expect(settlement.kind).toBe('failed');
    if (settlement.kind === 'failed') {
      expect(settlement.error.message).toContain('codex daemon internal error');
    }
    await runtime.stop();
  });

  it('settles pending submissions as stopped when stop() is called mid-turn', async () => {
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({ client });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const submission = requireSubmitted(
      await runtime.submit({ text: 'in flight' }),
    );
    await runtime.stop();

    const settlement = await submission.settled;
    expect(settlement).toEqual({ kind: 'stopped' });
  });
});

/**
 * One native turn, one ended fact.
 *
 * Codex's `turn/completed` is the whole of a native turn's end. When the
 * app-server folds a mid-turn submission into an already-running turn, both
 * Dreamux submissions settle from that one terminal — and it is still one end,
 * because the fact describes the runtime's turn, not the requests inside it.
 */
describe('CodexRuntime token usage', () => {
  const usage = (inputTokens = 28_568, outputTokens = 69) => ({
    total: {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      cachedInputTokens: Math.min(10_000, inputTokens),
      reasoningOutputTokens: 10,
    },
    last: { totalTokens: 14_500 },
    modelContextWindow: 29_000,
  });

  it('keeps only the latest cumulative snapshot and emits it before the end without changing completion text', async () => {
    const activity: RuntimeActivity[] = [];
    const { deps, client } = makeDeps({
      client: new FakeCodexRpcClient({ autoComplete: false }),
      events: (fact) => {
        if (
          fact.kind === 'turn.result' ||
          fact.kind === 'session.title.changed'
        )
          return;
        activity.push(fact);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();
    const first = requireSubmitted(await runtime.submit({ text: 'first' }));
    client.emitTokenUsage('fresh-thread-1', 'turn-1', usage(500, 10));
    client.emitTokenUsage('fresh-thread-1', 'turn-1', usage());
    client.emitTokenUsage('foreign-thread', 'turn-other', usage(999_999, 10));
    expect(activity).toEqual([]);
    client.emitCompleted('fresh-thread-1', 'turn-1', 'first answer');
    expect(activity.map((fact) => fact.kind)).toEqual([
      'assistant.message',
      'token.usage',
      'turn.ended',
    ]);
    expect(activity.at(-2)).toEqual({
      kind: 'token.usage',
      occurredAt: expect.any(Number),
      id: 'turn-1',
      inputTokens: 28_568,
      outputTokens: 69,
      context: { usedTokens: 14_500, windowTokens: 29_000 },
      cache: { cachedTokens: 10_000, cacheBaseTokens: 28_568 },
    });
    await expect(first.settled).resolves.toMatchObject({
      completion: { resultText: 'first answer' },
    });

    const second = requireSubmitted(await runtime.submit({ text: 'second' }));
    client.emitTokenUsage('fresh-thread-1', 'turn-2', usage(40_000, 100));
    client.emitTurnFailed('fresh-thread-1', 'turn-2', 'model failed');
    expect(activity.at(-2)).toMatchObject({
      kind: 'token.usage',
      id: 'turn-2',
      inputTokens: 40_000,
      outputTokens: 100,
    });
    expect(activity.at(-1)).toMatchObject({
      kind: 'turn.ended',
      status: 'failed',
      reason: 'model failed',
    });
    await second.settled;
    const usageCount = activity.filter(
      (fact) => fact.kind === 'token.usage',
    ).length;
    await runtime.stop();
    expect(activity.filter((fact) => fact.kind === 'token.usage')).toHaveLength(
      usageCount,
    );
  });

  it('preserves the interrupt marker before usage and the native interrupted end', async () => {
    const activity: RuntimeActivity[] = [];
    const { deps, client } = makeDeps({
      client: new FakeCodexRpcClient({ autoComplete: false }),
      events: (fact) => {
        if (
          fact.kind === 'turn.result' ||
          fact.kind === 'session.title.changed'
        )
          return;
        activity.push(fact);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();
    const submission = requireSubmitted(await runtime.submit({ text: 'work' }));
    client.emitTokenUsage('fresh-thread-1', 'turn-1', usage());
    client.emitTurnInterrupted('fresh-thread-1', 'turn-1');
    expect(activity).toEqual([
      {
        kind: 'turn.interrupted',
        occurredAt: expect.any(Number),
        id: 'turn-1',
      },
      {
        kind: 'token.usage',
        occurredAt: expect.any(Number),
        id: 'turn-1',
        inputTokens: 28_568,
        outputTokens: 69,
        context: { usedTokens: 14_500, windowTokens: 29_000 },
        cache: { cachedTokens: 10_000, cacheBaseTokens: 28_568 },
      },
      {
        kind: 'turn.ended',
        occurredAt: expect.any(Number),
        status: 'interrupted',
        reason: null,
      },
    ]);
    await expect(submission.settled).resolves.toMatchObject({
      kind: 'completion',
      completion: { status: 'completed', resultText: null },
    });
    await runtime.stop();
  });

  it('does not wait for admission before displaying usage and the native end', async () => {
    const activity: RuntimeActivity[] = [];
    const { deps, client } = makeDeps({
      client: new FakeCodexRpcClient({ autoComplete: false }),
      events: (fact) => {
        if (
          fact.kind === 'turn.result' ||
          fact.kind === 'session.title.changed'
        )
          return;
        activity.push(fact);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();
    client.block('turn/start');
    const admission = runtime.submit({ text: 'work' });
    await waitFor(() => client.hasBlocked('turn/start'));
    client.emitTokenUsage('fresh-thread-1', 'turn-early', usage());
    client.emitCompleted('fresh-thread-1', 'turn-early', 'answer');
    expect(activity.at(-2)).toMatchObject({
      kind: 'token.usage',
      id: 'turn-early',
    });
    expect(activity.at(-1)).toMatchObject({ kind: 'turn.ended' });
    client.emitCompleted('fresh-thread-1', 'turn-early', 'answer');
    expect(
      activity.filter(
        (fact) => fact.kind === 'token.usage' && fact.id === 'turn-early',
      ),
    ).toHaveLength(1);
    client.release('turn/start', { turn: { id: 'turn-early' } });
    await requireSubmitted(await admission).settled;
    await runtime.stop();
  });

  it('omits context entirely when codex holds no positive window size, so the line stays n/a', async () => {
    const activity: RuntimeActivity[] = [];
    const { deps, client } = makeDeps({
      client: new FakeCodexRpcClient({ autoComplete: false }),
      events: (fact) => {
        if (
          fact.kind === 'turn.result' ||
          fact.kind === 'session.title.changed'
        )
          return;
        activity.push(fact);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();
    const submission = requireSubmitted(await runtime.submit({ text: 'work' }));
    client.emitTokenUsage('fresh-thread-1', 'turn-1', {
      ...usage(),
      modelContextWindow: null,
    });
    client.emitCompleted('fresh-thread-1', 'turn-1', 'answer');
    await submission.settled;
    expect(activity.at(-2)).toEqual({
      kind: 'token.usage',
      occurredAt: expect.any(Number),
      id: 'turn-1',
      inputTokens: 28_568,
      outputTokens: 69,
      context: null,
      cache: { cachedTokens: 10_000, cacheBaseTokens: 28_568 },
    });
    await runtime.stop();
  });

  it('omits cache when cachedInputTokens is absent or inputTokens is zero, and preserves explicit zero cache hits', async () => {
    const activity: RuntimeActivity[] = [];
    const { deps, client } = makeDeps({
      client: new FakeCodexRpcClient({ autoComplete: false }),
      events: (fact) => {
        if (
          fact.kind === 'turn.result' ||
          fact.kind === 'session.title.changed'
        )
          return;
        activity.push(fact);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    // Missing cachedInputTokens -> cache omitted.
    const sub1 = requireSubmitted(await runtime.submit({ text: 'work-1' }));
    client.emitTokenUsage('fresh-thread-1', 'turn-1', {
      total: { inputTokens: 1_000, outputTokens: 20 },
      last: { totalTokens: 500 },
      modelContextWindow: 10_000,
    });
    client.emitCompleted('fresh-thread-1', 'turn-1', 'answer-1');
    await sub1.settled;
    const token1 = activity.at(-2);
    expect(token1).toEqual({
      kind: 'token.usage',
      occurredAt: expect.any(Number),
      id: 'turn-1',
      inputTokens: 1_000,
      outputTokens: 20,
      context: { usedTokens: 500, windowTokens: 10_000 },
    });
    expect(token1 !== undefined && 'cache' in token1).toBe(false);
    expect(token1 !== undefined && 'speed' in token1).toBe(false);

    // Zero inputTokens with cachedInputTokens: 0 -> cache omitted (denominator 0).
    const sub2 = requireSubmitted(await runtime.submit({ text: 'work-2' }));
    client.emitTokenUsage('fresh-thread-1', 'turn-2', {
      total: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      last: { totalTokens: 0 },
      modelContextWindow: 10_000,
    });
    client.emitCompleted('fresh-thread-1', 'turn-2', 'answer-2');
    await sub2.settled;
    const token2 = activity.at(-2);
    expect(token2?.kind).toBe('token.usage');
    expect(token2 !== undefined && 'cache' in token2).toBe(false);

    // Positive inputTokens with cachedInputTokens: 0 -> explicit 0% cache hit retained.
    const sub3 = requireSubmitted(await runtime.submit({ text: 'work-3' }));
    client.emitTokenUsage('fresh-thread-1', 'turn-3', {
      total: { inputTokens: 1_000, outputTokens: 20, cachedInputTokens: 0 },
      last: { totalTokens: 500 },
      modelContextWindow: 10_000,
    });
    client.emitCompleted('fresh-thread-1', 'turn-3', 'answer-3');
    await sub3.settled;
    expect(activity.at(-2)).toEqual({
      kind: 'token.usage',
      occurredAt: expect.any(Number),
      id: 'turn-3',
      inputTokens: 1_000,
      outputTokens: 20,
      context: { usedTokens: 500, windowTokens: 10_000 },
      cache: { cachedTokens: 0, cacheBaseTokens: 1_000 },
    });
    await runtime.stop();
  });

  it('treats a zero window like a missing one, even with used tokens present', async () => {
    const activity: RuntimeActivity[] = [];
    const { deps, client } = makeDeps({
      client: new FakeCodexRpcClient({ autoComplete: false }),
      events: (fact) => {
        if (
          fact.kind === 'turn.result' ||
          fact.kind === 'session.title.changed'
        )
          return;
        activity.push(fact);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();
    const submission = requireSubmitted(await runtime.submit({ text: 'work' }));
    client.emitTokenUsage('fresh-thread-1', 'turn-1', {
      ...usage(),
      modelContextWindow: 0,
    });
    client.emitCompleted('fresh-thread-1', 'turn-1', 'answer');
    await submission.settled;
    const token = activity.at(-2);
    expect(token?.kind === 'token.usage' && token.context).toBeNull();
    await runtime.stop();
  });

  it('does not repeat the previous turn snapshot when the next same-thread turn ends without an update', async () => {
    const activity: RuntimeActivity[] = [];
    const { deps, client } = makeDeps({
      client: new FakeCodexRpcClient({ autoComplete: false }),
      events: (fact) => {
        if (
          fact.kind === 'turn.result' ||
          fact.kind === 'session.title.changed'
        )
          return;
        activity.push(fact);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();
    const first = requireSubmitted(await runtime.submit({ text: 'first' }));
    client.emitTokenUsage('fresh-thread-1', 'turn-1', usage());
    client.emitCompleted('fresh-thread-1', 'turn-1', 'first answer');
    await first.settled;
    expect(activity.filter((fact) => fact.kind === 'token.usage')).toHaveLength(
      1,
    );

    // Turn 2 fails on the same thread before any tokenUsage notification: its
    // end must not re-label turn 1's counters as turn 2's usage.
    const second = requireSubmitted(await runtime.submit({ text: 'second' }));
    client.emitTurnFailed('fresh-thread-1', 'turn-2', 'model failed');
    await second.settled;
    expect(activity.map((fact) => fact.kind)).toEqual([
      'assistant.message',
      'token.usage',
      'turn.ended',
      'turn.ended',
    ]);
    expect(
      activity.some(
        (fact) => fact.kind === 'token.usage' && fact.id === 'turn-2',
      ),
    ).toBe(false);
    await runtime.stop();
  });
});

describe('CodexRuntime native turn end', () => {
  it('reports one completed end for a native turn that folded two submissions', async () => {
    const nativeEnds: NativeTurnEnd[] = [];
    const client = new FakeCodexRpcClient({
      autoComplete: false,
      scriptedTurnIds: ['turn-folded', 'turn-folded'],
    });
    const { deps } = makeDeps({
      client,
      events: (activity) => {
        if (
          activity.kind === 'turn.result' ||
          activity.kind === 'session.title.changed'
        )
          return;
        if (activity.kind === 'turn.ended') nativeEnds.push(activity);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const first = requireSubmitted(await runtime.submit({ text: 'first' }));
    const second = requireSubmitted(
      await runtime.submit({ text: 'folded in' }),
    );
    client.emitCompleted('fresh-thread-1', 'turn-folded', 'shared result');
    await first.settled;
    await second.settled;

    expect(nativeEnds.map((end) => end.status)).toEqual(['completed']);
    // No logical membership: the fact names no submission, turn id, or target.
    expect(Object.keys(nativeEnds[0]!).sort()).toEqual([
      'kind',
      'occurredAt',
      'reason',
      'status',
    ]);
    expect(Object.isFrozen(nativeEnds[0])).toBe(true);
    await runtime.stop();
  });

  it('reports one end per native turn when two submissions ran as two turns', async () => {
    const nativeEnds: NativeTurnEnd[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      events: (activity) => {
        if (
          activity.kind === 'turn.result' ||
          activity.kind === 'session.title.changed'
        )
          return;
        if (activity.kind === 'turn.ended') nativeEnds.push(activity);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const first = requireSubmitted(await runtime.submit({ text: 'first' }));
    const second = requireSubmitted(await runtime.submit({ text: 'second' }));
    client.emitCompleted('fresh-thread-1', 'turn-1', 'first result');
    client.emitCompleted('fresh-thread-1', 'turn-2', 'second result');
    await first.settled;
    await second.settled;

    expect(nativeEnds.map((end) => end.status)).toEqual([
      'completed',
      'completed',
    ]);
    await runtime.stop();
  });

  it('reports nothing while a turn is still running', async () => {
    const nativeEnds: NativeTurnEnd[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      events: (activity) => {
        if (
          activity.kind === 'turn.result' ||
          activity.kind === 'session.title.changed'
        )
          return;
        if (activity.kind === 'turn.ended') nativeEnds.push(activity);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    requireSubmitted(await runtime.submit({ text: 'in flight' }));
    client.emitItem('fresh-thread-1', 'turn-1', 'completed', {
      type: 'agentMessage',
      id: 'item-mid',
      text: 'thinking out loud',
    });

    expect(nativeEnds).toHaveLength(0);
    await runtime.stop();
  });

  it('reports failed when the native turn carried an error', async () => {
    const nativeEnds: NativeTurnEnd[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      events: (activity) => {
        if (
          activity.kind === 'turn.result' ||
          activity.kind === 'session.title.changed'
        )
          return;
        if (activity.kind === 'turn.ended') nativeEnds.push(activity);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const submission = requireSubmitted(
      await runtime.submit({ text: 'do the thing' }),
    );
    client.emitTurnFailed('fresh-thread-1', 'turn-1', 'model refused');
    await submission.settled;

    expect(nativeEnds.map((end) => end.status)).toEqual(['failed']);
    await runtime.stop();
  });

  it('decodes command display on start and completion without changing raw arguments', async () => {
    const activity: RuntimeActivity[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      events: (fact) => {
        if (
          fact.kind === 'turn.result' ||
          fact.kind === 'session.title.changed'
        )
          return;
        activity.push(fact);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();
    const submission = requireSubmitted(
      await runtime.submit({ text: 'check the script' }),
    );
    const command = "/usr/bin/zsh -lc 'node --check script.mjs\necho done'";
    for (const phase of ['started', 'completed'] as const) {
      client.emitItem('fresh-thread-1', 'turn-1', phase, {
        type: 'commandExecution',
        id: 'exec-1',
        command,
        commandActions: [
          { type: 'unknown', command: 'node --check script.mjs' },
        ],
        status: phase === 'started' ? 'inProgress' : 'completed',
        aggregatedOutput: phase === 'completed' ? 'done' : null,
      });
    }
    expect(activity.filter((fact) => fact.kind === 'tool.call')).toEqual(
      ['started', 'completed'].map((status) => ({
        kind: 'tool.call',
        occurredAt: expect.any(Number),
        id: 'exec-1',
        toolName: 'exec_command',
        action: 'run',
        summary: 'node --check script.mjs',
        invocation: 'node --check script.mjs\necho done',
        items: [],
        status,
        arguments: command,
        result: status === 'completed' ? 'done' : null,
        error: null,
      })),
    );
    client.emitCompleted('fresh-thread-1', 'turn-1', 'checked');
    await submission.settled;
    await runtime.stop();
  });

  it('projects what a web search asked for, which it states outside an argument member', async () => {
    const activity: RuntimeActivity[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      events: (fact) => {
        if (
          fact.kind === 'turn.result' ||
          fact.kind === 'session.title.changed'
        )
          return;
        activity.push(fact);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();
    const submission = requireSubmitted(
      await runtime.submit({ text: 'look it up' }),
    );
    const action = {
      type: 'search',
      queries: ['rust async traits', 'pin projection'],
    };
    for (const phase of ['started', 'completed'] as const) {
      client.emitItem('fresh-thread-1', 'turn-1', phase, {
        type: 'webSearch',
        id: 'search-1',
        query: 'rust async traits',
        action,
      });
    }
    // A web search carries no `arguments`/`input`/`command`/`changes` member,
    // so without this mapping the row could show nothing about what was asked.
    // The label the TUI picks is unchanged, and the item has no invocation.
    expect(activity.filter((fact) => fact.kind === 'tool.call')).toEqual(
      ['started', 'completed'].map((status) => ({
        kind: 'tool.call',
        occurredAt: expect.any(Number),
        id: 'search-1',
        toolName: 'web_search',
        action: 'search',
        summary: 'rust async traits …',
        invocation: null,
        items: [],
        status,
        arguments: { query: 'rust async traits', action },
        result: null,
        error: null,
      })),
    );
    client.emitCompleted('fresh-thread-1', 'turn-1', 'found it');
    await submission.settled;
    await runtime.stop();
  });

  it('leaves out the action a plain web search reports as null', async () => {
    const activity: RuntimeActivity[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      events: (fact) => {
        if (
          fact.kind === 'turn.result' ||
          fact.kind === 'session.title.changed'
        )
          return;
        activity.push(fact);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();
    const submission = requireSubmitted(
      await runtime.submit({ text: 'look it up' }),
    );
    // A query-only search states its action as null, not as an absent member;
    // showing `"action": null` in the row's arguments would be noise.
    client.emitItem('fresh-thread-1', 'turn-1', 'completed', {
      type: 'webSearch',
      id: 'search-1',
      query: 'rust async traits',
      action: null,
    });
    expect(activity.filter((fact) => fact.kind === 'tool.call')).toEqual([
      {
        kind: 'tool.call',
        occurredAt: expect.any(Number),
        id: 'search-1',
        toolName: 'web_search',
        action: 'search',
        summary: 'rust async traits',
        invocation: null,
        items: [],
        status: 'completed',
        arguments: { query: 'rust async traits' },
        result: null,
        error: null,
      },
    ]);
    client.emitCompleted('fresh-thread-1', 'turn-1', 'found it');
    await submission.settled;
    await runtime.stop();
  });

  it('unwraps Codex mcpToolCall result envelopes for COT activity display', async () => {
    const activity: RuntimeActivity[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      events: (fact) => {
        if (
          fact.kind === 'turn.result' ||
          fact.kind === 'session.title.changed'
        )
          return;
        activity.push(fact);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();
    const submission = requireSubmitted(
      await runtime.submit({ text: 'call mcp tools' }),
    );

    client.emitItem('fresh-thread-1', 'turn-1', 'started', {
      type: 'mcpToolCall',
      id: 'mcp-1',
      server: 'channel-feishu',
      tool: 'reply',
      arguments: { text: 'hello' },
      result: null,
      error: null,
    });
    client.emitItem('fresh-thread-1', 'turn-1', 'completed', {
      type: 'mcpToolCall',
      id: 'mcp-1',
      server: 'channel-feishu',
      tool: 'reply',
      arguments: { text: 'hello' },
      result: {
        content: [{ type: 'text', text: '{"message_ids":["m1"]}' }],
        structuredContent: { message_ids: ['m1'] },
        _meta: { server: 'channel-feishu' },
      },
      error: null,
    });
    client.emitItem('fresh-thread-1', 'turn-1', 'completed', {
      type: 'mcpToolCall',
      id: 'mcp-2',
      server: 'teammate',
      tool: 'spawn',
      arguments: {},
      result: {
        content: [
          { type: 'text', text: 'Spawned worker-1.' },
          { type: 'text', text: 'Wait for completion.' },
        ],
        structuredContent: null,
        _meta: null,
      },
      error: null,
    });
    client.emitItem('fresh-thread-1', 'turn-1', 'completed', {
      type: 'mcpToolCall',
      id: 'mcp-3',
      server: 'media',
      tool: 'screenshot',
      arguments: {},
      result: {
        content: [{ type: 'image', data: 'abc', mimeType: 'image/png' }],
        structuredContent: null,
        _meta: null,
      },
      error: null,
    });
    client.emitItem('fresh-thread-1', 'turn-1', 'completed', {
      type: 'mcpToolCall',
      id: 'mcp-4',
      server: 'noop',
      tool: 'empty',
      arguments: {},
      result: { content: [], structuredContent: null, _meta: null },
      error: null,
    });
    client.emitItem('fresh-thread-1', 'turn-1', 'completed', {
      type: 'mcpToolCall',
      id: 'mcp-5',
      server: 'noop',
      tool: 'null_result',
      arguments: {},
      result: null,
      error: null,
    });

    expect(
      activity
        .filter((fact) => fact.kind === 'tool.call')
        .map((fact) => ({
          id: fact.id,
          toolName: fact.toolName,
          status: fact.status,
          result: fact.result,
        })),
    ).toEqual([
      {
        id: 'mcp-1',
        toolName: 'channel-feishu.reply',
        status: 'started',
        result: null,
      },
      {
        id: 'mcp-1',
        toolName: 'channel-feishu.reply',
        status: 'completed',
        result: { message_ids: ['m1'] },
      },
      {
        id: 'mcp-2',
        toolName: 'teammate.spawn',
        status: 'completed',
        result: 'Spawned worker-1.\nWait for completion.',
      },
      {
        id: 'mcp-3',
        toolName: 'media.screenshot',
        status: 'completed',
        result: [{ type: 'image', data: 'abc', mimeType: 'image/png' }],
      },
      {
        id: 'mcp-4',
        toolName: 'noop.empty',
        status: 'completed',
        result: null,
      },
      {
        id: 'mcp-5',
        toolName: 'noop.null_result',
        status: 'completed',
        result: null,
      },
    ]);

    client.emitCompleted('fresh-thread-1', 'turn-1', 'done');
    await submission.settled;
    await runtime.stop();
  });

  it('ends a native turn no submission ever bound, after its items displayed', async () => {
    const activity: RuntimeActivity[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      events: (fact) => {
        if (
          fact.kind === 'turn.result' ||
          fact.kind === 'session.title.changed'
        )
          return;
        activity.push(fact);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    // The orphan turn: `turn/start` never answers, so the admission is
    // ambiguous and no submission binds — while codex ran the turn anyway and
    // reports its items and its terminal. Both halves belong on the display
    // line: a card belongs to no turn, so this end closes whatever card these
    // items opened, and is ignored when none is open.
    client.block('turn/start');
    const admission = runtime.submit({ text: 'lost in flight' });
    await waitFor(() => client.hasBlocked('turn/start'));
    client.rejectBlocked('turn/start', new Error('connection dropped'));
    expect((await admission).status).toBe('ambiguous');

    client.emitCompleted('fresh-thread-1', 'turn-orphan', 'orphan result');
    await waitFor(() => activity.some((fact) => fact.kind === 'turn.ended'));

    expect(activity.map((fact) => fact.kind)).toEqual([
      'assistant.message',
      'turn.ended',
    ]);
    expect(activity.at(-1)).toMatchObject({
      status: 'completed',
      reason: null,
    });
    await runtime.stop();
    // stop() reports its own interrupted end without asking whether a turn was
    // open; the runtime keeps no such answer, and a consumer with nothing open
    // ignores it.
    expect(
      activity
        .filter((fact) => fact.kind === 'turn.ended')
        .map((fact) => fact.status),
    ).toEqual(['completed', 'interrupted']);
  });

  it('reports the end while an admission is still in flight', async () => {
    // The display line is not behind the admissions gate. codex finished a turn
    // of its own while a `turn/start` this runtime issued has not answered yet,
    // and the end goes out then — the gate exists so `finalize` does not settle
    // a submission that has not bound yet, which is push-back's problem.
    const nativeEnds: NativeTurnEnd[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      events: (activity) => {
        if (
          activity.kind === 'turn.result' ||
          activity.kind === 'session.title.changed'
        )
          return;
        if (activity.kind === 'turn.ended') nativeEnds.push(activity);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    client.block('turn/start');
    const admission = runtime.submit({ text: 'still admitting' });
    await waitFor(() => client.hasBlocked('turn/start'));

    client.emitCompleted('fresh-thread-1', 'turn-orphan', 'orphan result');
    await waitFor(() => nativeEnds.length === 1);
    expect(nativeEnds[0]).toMatchObject({ status: 'completed', reason: null });

    client.rejectBlocked('turn/start', new Error('connection dropped'));
    expect((await admission).status).toBe('ambiguous');
    await runtime.stop();
    expect(nativeEnds.map((end) => end.status)).toEqual([
      'completed',
      'interrupted',
    ]);
  });

  it('ends a turn codex only ever sent items for, when stop() tears it down', async () => {
    const nativeEnds: NativeTurnEnd[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      events: (activity) => {
        if (
          activity.kind === 'turn.result' ||
          activity.kind === 'session.title.changed'
        )
          return;
        if (activity.kind === 'turn.ended') nativeEnds.push(activity);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const submission = requireSubmitted(await runtime.submit({ text: 'work' }));
    client.emitCompleted('fresh-thread-1', 'turn-1', 'done');
    await submission.settled;

    // A turn with no submission and no terminal of its own: the only thing this
    // runtime knows about it is that codex showed something for it. It is still
    // a native turn, and stop() ends it.
    client.emitItem('fresh-thread-1', 'turn-observed', 'completed', {
      type: 'agentMessage',
      id: 'item-observed',
      text: 'a turn nobody asked for',
    });
    await runtime.stop();

    expect(nativeEnds.map((end) => end.status)).toEqual([
      'completed',
      'interrupted',
    ]);
  });

  it('ends a turn codex only ever sent items for, when the protocol fails', async () => {
    const nativeEnds: NativeTurnEnd[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      events: (activity) => {
        if (
          activity.kind === 'turn.result' ||
          activity.kind === 'session.title.changed'
        )
          return;
        if (activity.kind === 'turn.ended') nativeEnds.push(activity);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const submission = requireSubmitted(await runtime.submit({ text: 'work' }));
    client.emitCompleted('fresh-thread-1', 'turn-1', 'done');
    await submission.settled;
    client.emitItem('fresh-thread-1', 'turn-observed', 'completed', {
      type: 'agentMessage',
      id: 'item-observed',
      text: 'a turn nobody asked for',
    });

    client.emitUnscopedError('fresh-thread-1', 'codex daemon internal error');
    await waitFor(() => nativeEnds.length === 2);

    expect(nativeEnds.map((end) => end.status)).toEqual([
      'completed',
      'failed',
    ]);
    expect(nativeEnds.at(-1)!.reason).toContain('codex daemon internal error');
    await runtime.stop();
  });

  it('reports a text-free context.compacted activity on item completion only', async () => {
    const events: RuntimeActivity[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      events: (activity) => {
        if (
          activity.kind === 'turn.result' ||
          activity.kind === 'session.title.changed'
        )
          return;
        events.push(activity);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    requireSubmitted(await runtime.submit({ text: 'work' }));
    client.emitItem('fresh-thread-1', 'turn-1', 'started', {
      type: 'contextCompaction',
      id: 'compact-1',
    });
    expect(events).toEqual([]);
    client.emitItem('fresh-thread-1', 'turn-1', 'completed', {
      type: 'contextCompaction',
      id: 'compact-1',
    });
    expect(events).toEqual([
      {
        kind: 'context.compacted',
        occurredAt: expect.any(Number),
        id: 'compact-1',
      },
    ]);
    await runtime.stop();
  });

  it('reports failed once for every turn an unscoped protocol failure tore down', async () => {
    const nativeEnds: NativeTurnEnd[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      events: (activity) => {
        if (
          activity.kind === 'turn.result' ||
          activity.kind === 'session.title.changed'
        )
          return;
        if (activity.kind === 'turn.ended') nativeEnds.push(activity);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const submission = requireSubmitted(await runtime.submit({ text: 'work' }));
    client.emitUnscopedError('fresh-thread-1', 'codex daemon internal error');
    await submission.settled;

    expect(nativeEnds.map((end) => end.status)).toEqual(['failed']);
    await runtime.stop();
  });

  it('reports only an interrupted end, exactly once, when stop() tears down a turn mid-flight', async () => {
    const events: RuntimeActivity[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      events: (activity) => {
        if (
          activity.kind === 'turn.result' ||
          activity.kind === 'session.title.changed'
        )
          return;
        events.push(activity);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const submission = requireSubmitted(
      await runtime.submit({ text: 'in flight' }),
    );
    await runtime.stop();
    await expect(submission.settled).resolves.toEqual({ kind: 'stopped' });
    // A second stop() is a no-op at the runtime: nothing is torn down twice,
    // so no second end is reported.
    await runtime.stop();

    expect(events).toEqual([
      {
        kind: 'turn.ended',
        occurredAt: expect.any(Number),
        status: 'interrupted',
        reason: null,
      },
    ]);
  });

  it('reports the teardown end after a turn already completed: the runtime holds no display state', async () => {
    // The manager does not remember that the turn ended, and does not ask.
    // stop() reports an interrupted end regardless; a card belongs to no turn,
    // and a consumer with nothing open ignores the end (rule 8).
    const nativeEnds: NativeTurnEnd[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      events: (activity) => {
        if (
          activity.kind === 'turn.result' ||
          activity.kind === 'session.title.changed'
        )
          return;
        if (activity.kind === 'turn.ended') nativeEnds.push(activity);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const submission = requireSubmitted(await runtime.submit({ text: 'work' }));
    client.emitCompleted('fresh-thread-1', 'turn-1', 'done');
    await submission.settled;
    await runtime.stop();

    expect(nativeEnds.map((end) => end.status)).toEqual([
      'completed',
      'interrupted',
    ]);
  });
});

describe('CodexRuntime outputSchema binding', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      values: {
        type: 'object',
        additionalProperties: false,
        properties: {},
        required: [],
      },
    },
    required: ['values'],
  } as const;

  it('binds the schema once at create time and reapplies the SAME wire schema to every native turn', async () => {
    const codec = compileCodexOutputSchema(
      schema as unknown as Record<string, unknown>,
    );
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({ client, codec });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    await runtime.submit({ text: 'first' });
    await runtime.submit({ text: 'second' });

    const turnStarts = client.requests.filter((r) => r.method === 'turn/start');
    expect(turnStarts).toHaveLength(2);
    for (const request of turnStarts) {
      expect(
        (request.params as { outputSchema?: unknown }).outputSchema,
      ).toEqual(codec.wireSchema);
    }
    // AgentRuntimeSubmissionInput carries only `text` — there is structurally
    // no field a caller could use to vary the schema per submit.
    await runtime.stop();
  });

  it('shows the turn codex reported even when the encoded text cannot be restored', async () => {
    // The card reports what codex did: the turn completed. Restoring the
    // encoded text is push-back's work on that same terminal, and when it fails
    // it fails the submission — it does not turn codex's completed turn into a
    // failure on the display line.
    const nativeEnds: NativeTurnEnd[] = [];
    const codec = compileCodexOutputSchema(
      schema as unknown as Record<string, unknown>,
    );
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      codec,
      events: (activity) => {
        if (
          activity.kind === 'turn.result' ||
          activity.kind === 'session.title.changed'
        )
          return;
        if (activity.kind === 'turn.ended') nativeEnds.push(activity);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const submission = requireSubmitted(await runtime.submit({ text: 'go' }));
    client.emitCompleted(
      'fresh-thread-1',
      'turn-1',
      'not the encoded envelope',
    );
    await expect(submission.settled).resolves.toMatchObject({
      kind: 'completion',
      completion: { status: 'failed' },
    });

    expect(nativeEnds.map((end) => end.status)).toEqual(['completed']);
    await runtime.stop();
  });

  it('restores the codec-encoded assistant text before it reaches settlement', async () => {
    const codec = compileCodexOutputSchema(
      schema as unknown as Record<string, unknown>,
    );
    const client = new FakeCodexRpcClient({ autoComplete: true });
    const { deps } = makeDeps({ client, codec });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();

    const submission = requireSubmitted(await runtime.submit({ text: 'go' }));
    const settlement = await submission.settled;
    expect(settlement.kind).toBe('completion');
    if (
      settlement.kind === 'completion' &&
      settlement.completion.status === 'completed'
    ) {
      expect(settlement.completion.resultText).toBe('{"values":{}}');
    }
    await runtime.stop();
  });
});

describe('MCP server list passthrough encoding', () => {
  it('renders exactly the Core-supplied MCP server list, unmutated, into the launched extra args', async () => {
    const servers: AgentRuntimeMcpServer[] = [
      { name: 'core.feishu', command: 'node', args: ['server.js'] },
      // A logical name with characters that would corrupt a naive TOML key
      // if it were sanitized instead of quoted: dots, quotes, unicode.
      { name: 'weird "name".with.dots 中文', command: 'node', args: [] },
    ];
    let capturedArgs: string[] | undefined;
    const process = new FakeCodexProcess();
    const client = new FakeCodexRpcClient();
    vi.mocked(CodexProcess).mockImplementation((opts: CodexProcessOptions) => {
      capturedArgs = opts.extraArgs;
      return process as unknown as CodexProcess;
    });
    vi.mocked(CodexRpcClient).mockImplementation(
      () => client as unknown as CodexRpcClient,
    );
    const provider = createCodexAgentRuntimeProvider();

    const context: AgentRuntimeCreateContext<
      ReturnType<typeof defaultDispatcherCodexConfig>
    > = {
      identity: identity(null),
      config: defaultDispatcherCodexConfig(),
      cwd: '/fake/cwd',
      mcpServers: servers,
      skillSources: [],
      disabledFeatures: [],
      paths: FAKE_PATHS,
      state: noopStateSink(),

      events: () => undefined,
      logger,
    };
    const runtime = await provider.createRuntime(context);
    await runtime.start();

    expect(capturedArgs).toBeDefined();
    // The extraArgs also carry this provider's own approval_policy
    // override ahead of the MCP block; what this test owns is that the MCP
    // block itself is the exact same rendering the pure encoder would produce
    // from the exact same list — the provider never discovers, appends, or
    // mutates servers before handing them to the encoder.
    const expected = codexMcpServerArgs(servers);
    expect(capturedArgs!.slice(-expected.length)).toEqual(expected);
    const joined = capturedArgs!.join(' ');
    expect(joined).toContain('weird \\"name\\".with.dots 中文');
    await runtime.stop();
  });
});

describe('AgentRuntimeProvider public surface', () => {
  it('provides Codex operations through the neutral Provider contract', async () => {
    const provider: AgentRuntimeProvider<unknown> =
      createCodexAgentRuntimeProvider();
    expect(typeof provider.readRecentActivity).toBe('function');
    expect(typeof provider.createRuntime).toBe('function');
    expect(typeof provider.operatorStateRoot).toBe('function');
    expect(
      provider.operatorStateRoot!({
        HOME: '/operator',
        CODEX_HOME: '/chosen-codex',
      }),
    ).toBe('/chosen-codex');
    expect(typeof provider.onboard?.collect).toBe('function');
    expect(typeof provider.diagnostic?.binChecks).toBe('function');
    expect(typeof provider.diagnostic?.runDiagnostic).toBe('function');
    expect(
      await provider.config!.read(
        {},
        {
          file: 'config.json',
          prefix: 'agents.test.config',
          providerRef: 'builtin:codex',
          agentId: 'test',
        },
      ),
    ).toEqual(defaultDispatcherCodexConfig());
  });

  it('createRuntime() resolves to a handle typed as the neutral AgentRuntime interface', async () => {
    // TypeScript `private` is compile-time only, so a runtime reflection scan
    // of CodexRuntime's prototype would see its many private helpers too; the
    // real contract lives at the type level (every caller in this repo is
    // typechecked against `AgentRuntime`, never against `CodexRuntime`
    // itself). This assigns the created runtime to that exact interface type,
    // so this file fails to typecheck if the assignment ever needs a method
    // `AgentRuntime` does not declare.
    const provider = createCodexAgentRuntimeProvider();
    const runtimeHandle: import('@excitedjs/dreamux-types').AgentRuntime =
      await provider.createRuntime({
        identity: identity(null),
        config: defaultDispatcherCodexConfig(),
        cwd: '/fake/cwd',
        mcpServers: [],
        skillSources: [],
        disabledFeatures: [],
        paths: FAKE_PATHS,
        state: noopStateSink(),

        events: () => undefined,
        logger,
      });
    expect(typeof runtimeHandle.start).toBe('function');
    expect(typeof runtimeHandle.submit).toBe('function');
    expect(typeof runtimeHandle.stop).toBe('function');
    expect(typeof runtimeHandle.interrupt).toBe('function');
  });
});

describe('CodexRuntime ordered native results', () => {
  it.each(['stop', 'transport-close'] as const)(
    'keeps a folded input on its selected C when its positive ack resumes after %s teardown begins',
    async (fence) => {
      const published: RuntimeCompletion[] = [];
      const client = new FakeCodexRpcClient({ autoComplete: false });
      const state = new RecordingStateSink();
      const { deps } = makeDeps({
        client,
        state,
        events: (event) => {
          if (event.kind === 'turn.result') published.push(event.completion);
        },
      });
      const runtime = new CodexRuntime(identity(null), deps);
      await runtime.start();
      const first = requireSubmitted(
        await runtime.submit({ text: 'first input' }),
      );
      client.block('turn/start');
      const pending = runtime.submit({ text: 'folded late acknowledgement' });
      await waitFor(() => client.hasBlocked('turn/start'));
      client.emitCompleted(
        'fresh-thread-1',
        'turn-1',
        'selected before teardown',
      );
      expect(published).toHaveLength(1);
      const early = await first.settled;
      if (early.kind !== 'completion') throw new Error('early C missing');
      // A close cannot reject this response: the transport already received it.
      client.release('turn/start', { turn: { id: 'turn-1' } });
      if (fence === 'transport-close')
        client.emitClose(new Error('socket closed after response'));
      const stopping = runtime.stop();
      const late = await requireSubmitted(await pending).settled;
      if (late.kind !== 'completion')
        throw new Error('known C lost during teardown');
      expect(late.completion).toBe(early.completion);
      expect(late.completion).toBe(published[0]);
      await stopping;
      expect(published).toHaveLength(1);
      expect(state.updates.at(-1)).toMatchObject({
        kind: 'status',
        status: 'stopped',
      });
    },
  );
  it.each(['empty', 'invalid-schema'] as const)(
    'preserves the selected bound interrupted %s value without publishing a native report',
    async (mode) => {
      const published: RuntimeCompletion[] = [];
      const client = new FakeCodexRpcClient({ autoComplete: false });
      const codec =
        mode === 'empty'
          ? null
          : compileCodexOutputSchema({
              type: 'object',
              properties: { answer: { type: 'string' } },
              required: ['answer'],
              additionalProperties: false,
            });
      const { deps } = makeDeps({
        client,
        codec,
        events: (event) => {
          if (event.kind === 'turn.result') published.push(event.completion);
        },
      });
      const runtime = new CodexRuntime(identity(null), deps);
      await runtime.start();
      const input = requireSubmitted(await runtime.submit({ text: 'work' }));
      if (mode === 'invalid-schema')
        client.emitItem('fresh-thread-1', 'turn-1', 'completed', {
          type: 'agentMessage',
          id: 'invalid-partial',
          text: 'not encoded JSON',
        });
      client.emitTurnInterrupted('fresh-thread-1', 'turn-1');
      expect(await input.settled).toEqual({
        kind: 'completion',
        completion:
          mode === 'empty'
            ? { status: 'completed', resultText: null }
            : { status: 'failed', error: expect.any(Error) },
      });
      client.emitTurnInterrupted('fresh-thread-1', 'unbound-interrupted');
      expect(published).toEqual([]);
      await runtime.stop();
    },
  );
  it('publishes bound/folded and unbound normal/failed results, skips interruptions and connection loss', async () => {
    const published: RuntimeCompletion[] = [];
    const client = new FakeCodexRpcClient({
      autoComplete: false,
      scriptedTurnIds: ['folded', 'folded'],
    });
    const { deps } = makeDeps({
      client,
      events: (event) => {
        if (event.kind === 'turn.result') published.push(event.completion);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();
    const first = requireSubmitted(await runtime.submit({ text: 'first' }));
    const second = requireSubmitted(await runtime.submit({ text: 'folded' }));
    client.emitCompleted(
      'fresh-thread-1',
      'background-first',
      'background text',
    );
    client.emitCompleted('fresh-thread-1', 'folded', 'folded text');
    client.emitTurnFailed(
      'fresh-thread-1',
      'background-failed',
      'native failure',
    );
    expect(published).toEqual([
      { status: 'completed', resultText: 'background text' },
      { status: 'completed', resultText: 'folded text' },
      { status: 'failed', error: expect.any(Error) },
    ]);
    for (const submission of [first, second]) {
      const settlement = await submission.settled;
      if (settlement.kind !== 'completion')
        throw new Error('missing bound completion');
      expect(settlement.completion).toBe(published[1]);
    }
    const failed = requireSubmitted(
      await runtime.submit({ text: 'failed-bound' }),
    );
    client.emitTurnFailed('fresh-thread-1', 'turn-1', 'bound native failure');
    const failure = await failed.settled;
    if (failure.kind !== 'completion') throw new Error('missing bound failure');
    expect(failure.completion).toBe(published[3]);
    expect(published[3]?.status).toBe('failed');
    const interrupted = requireSubmitted(
      await runtime.submit({ text: 'interrupted-bound' }),
    );
    client.emitItem('fresh-thread-1', 'turn-2', 'completed', {
      type: 'agentMessage',
      id: 'partial',
      text: 'partial output',
    });
    client.emitTurnInterrupted('fresh-thread-1', 'turn-2');
    const partial = await interrupted.settled;
    expect(partial).toMatchObject({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'partial output' },
    });
    client.emitTurnInterrupted('fresh-thread-1', 'background-interrupted');
    client.emitClose(new Error('connection lost'));
    expect(published).toHaveLength(4);
    await runtime.stop();
  });
  it('publishes a bound terminal before a pending folded admission returns and gives the late input exactly C', async () => {
    const published: RuntimeCompletion[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const { deps } = makeDeps({
      client,
      events: (event) => {
        if (event.kind === 'turn.result') published.push(event.completion);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();
    const first = requireSubmitted(
      await runtime.submit({ text: 'first bound input' }),
    );
    client.block('turn/start');
    const pending = runtime.submit({ text: 'late folded input' });
    await waitFor(() => client.hasBlocked('turn/start'));
    client.emitCompleted(
      'fresh-thread-1',
      'turn-1',
      'native result before second receipt',
    );
    expect(published).toHaveLength(1);
    const early = await first.settled;
    if (early.kind !== 'completion')
      throw new Error('first input did not select C');
    expect(early.completion).toBe(published[0]);
    client.release('turn/start', { turn: { id: 'turn-1' } });
    const second = requireSubmitted(await pending);
    const late = await second.settled;
    if (late.kind !== 'completion')
      throw new Error('late input did not select C');
    expect(late.completion).toBe(early.completion);
    expect(published).toHaveLength(1);
    await runtime.stop();
  });
  it('publishes unbound codec failures and scoped fatal terminals as failed results', async () => {
    const published: RuntimeCompletion[] = [];
    const client = new FakeCodexRpcClient({ autoComplete: false });
    const codec = compileCodexOutputSchema({
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
      additionalProperties: false,
    });
    const { deps } = makeDeps({
      client,
      codec,
      events: (event) => {
        if (event.kind === 'turn.result') published.push(event.completion);
      },
    });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();
    const bound = requireSubmitted(await runtime.submit({ text: 'request' }));
    client.emitCompleted('fresh-thread-1', 'unbound-schema', 'invalid JSON');
    client.emitScopedError('fresh-thread-1', 'unbound-fatal', 'fatal');
    expect(published.map((result) => result.status)).toEqual([
      'failed',
      'failed',
    ]);
    await runtime.stop();
    expect(await bound.settled).toEqual({ kind: 'stopped' });
    expect(published).toHaveLength(2);
  });
});

it('keeps new-provider/old-host input values when the public context omits results', async () => {
  makeDeps();
  const provider = createCodexAgentRuntimeProvider();
  const context: AgentRuntimeCreateContext<
    ReturnType<typeof defaultDispatcherCodexConfig>
  > = {
    identity: identity(null),
    config: defaultDispatcherCodexConfig(),
    cwd: '/fake/cwd',
    state: noopStateSink(),
    events: () => undefined,
    paths: FAKE_PATHS,
    mcpServers: [],
    skillSources: [],
    disabledFeatures: [],
    logger,
  };
  const runtime = await provider.createRuntime(context);
  await runtime.start();
  const submission = requireSubmitted(
    await runtime.submit({ text: 'legacy host input' }),
  );
  expect(await submission.settled).toMatchObject({
    kind: 'completion',
    completion: { status: 'completed', resultText: 'legacy host input' },
  });
  await runtime.stop();
});

describe('CodexRuntime delivery by trigger', () => {
  async function started() {
    const client = new FakeCodexRpcClient();
    const { deps } = makeDeps({ client });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();
    return { client, runtime };
  }

  it.each(['completion', 'scheduled', 'agent-task', 'system'] as const)(
    'appends a %s submission to a busy thread instead of interrupting it',
    async (trigger) => {
      const { client, runtime } = await started();
      client.emitThreadStatus('fresh-thread-1', 'active');
      const admission = await runtime.submit({ text: 'news', trigger });
      // No turn was opened, so nothing settles: the text reached the thread.
      expect(admission).toEqual({ status: 'appended' });
      expect(client.methods).toContain('thread/inject_items');
      expect(client.methods).not.toContain('turn/start');
      await runtime.stop();
    },
  );

  it('starts a turn for the same submission once the thread is idle', async () => {
    const { client, runtime } = await started();
    client.emitThreadStatus('fresh-thread-1', 'active');
    await runtime.submit({ text: 'news', trigger: 'completion' });
    client.emitThreadStatus('fresh-thread-1', 'idle');
    const admission = await runtime.submit({
      text: 'more news',
      trigger: 'completion',
    });
    // Idle means the work stopped; the news is what resumes it.
    expect(requireSubmitted(admission)).toBeDefined();
    expect(client.methods).toContain('turn/start');
    await runtime.stop();
  });

  it('reports an in-flight inject rejection as ambiguous, never as a retryable failure', async () => {
    // The request left this process, so the item may already be in the thread
    // even though the reply never arrived. `failed` would let the caller retry
    // and the ledger release its key, together appending the same news twice.
    const { client, runtime } = await started();
    client.emitThreadStatus('fresh-thread-1', 'active');
    client.block('thread/inject_items');
    const pending = runtime.submit({ text: 'news', trigger: 'completion' });
    await waitFor(() => client.hasBlocked('thread/inject_items'));
    client.rejectBlocked('thread/inject_items', new Error('socket closed'));
    const admission = await pending;
    expect(admission.status).toBe('ambiguous');
    await runtime.stop();
  });

  it('steers a user submission even while the thread is busy', async () => {
    const { client, runtime } = await started();
    client.emitThreadStatus('fresh-thread-1', 'active');
    const admission = await runtime.submit({
      text: 'a person speaking',
      trigger: 'user',
    });
    // A person outranks the running work; this is the one trigger allowed to
    // cut the current response short.
    expect(requireSubmitted(admission)).toBeDefined();
    expect(client.methods).toContain('turn/start');
    expect(client.methods).not.toContain('thread/inject_items');
    await runtime.stop();
  });

  it('seeds busy state from the start response so a thread already mid-turn is not steered', async () => {
    // The status notification reports transitions only. A runtime attaching to
    // a thread that is already running would never hear "active", and would
    // deliver news as a steer — the exact interruption the trigger prevents.
    // thread/start already reports the status, so no extra read is needed.
    const client = new FakeCodexRpcClient();
    client.threadStatusType = 'active';
    const { deps } = makeDeps({ client });
    const runtime = new CodexRuntime(identity(null), deps);
    await runtime.start();
    const admission = await runtime.submit({
      text: 'news',
      trigger: 'completion',
    });
    expect(admission).toEqual({ status: 'appended' });
    expect(client.methods).toContain('thread/inject_items');
    expect(client.methods).not.toContain('turn/start');
    await runtime.stop();
  });

  it('states the trigger as turn/start turnTrigger', async () => {
    // codex's own optional source classification. It reaches the turn's
    // metadata only and changes no delivery behaviour; it is stated so a turn
    // started by a schedule or a completion report is distinguishable from one
    // a person typed.
    const { client, runtime } = await started();
    await runtime.submit({ text: 'a scheduled fire', trigger: 'scheduled' });
    const turnStart = client.requests.find((r) => r.method === 'turn/start');
    expect(turnStart?.params).toMatchObject({ turnTrigger: 'scheduled' });
    await runtime.stop();
  });

  it('states a user trigger as turnTrigger too', async () => {
    const { client, runtime } = await started();
    await runtime.submit({ text: 'a person speaking', trigger: 'user' });
    const turnStart = client.requests.find((r) => r.method === 'turn/start');
    expect(turnStart?.params).toMatchObject({ turnTrigger: 'user' });
    await runtime.stop();
  });

  it('omits turnTrigger for an untriggered submission', async () => {
    const { client, runtime } = await started();
    await runtime.submit({ text: 'untriggered' });
    const turnStart = client.requests.find((r) => r.method === 'turn/start');
    expect(turnStart?.params).not.toHaveProperty('turnTrigger');
    await runtime.stop();
  });

  it('ignores another thread status and treats an untriggered submission as before', async () => {
    const { client, runtime } = await started();
    client.emitThreadStatus('foreign-thread', 'active');
    const admission = await runtime.submit({ text: 'untriggered' });
    expect(requireSubmitted(admission)).toBeDefined();
    expect(client.methods).toContain('turn/start');
    expect(client.methods).not.toContain('thread/inject_items');
    await runtime.stop();
  });
});

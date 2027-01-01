import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  AgentRuntimeEvent,
  AgentRuntimePathContext,
  AgentRuntimeStateUpdate,
  DreamuxLogger,
} from '@excitedjs/dreamux-types';
import { SupervisedChild } from '@excitedjs/dreamux-utils';

import { defaultPiConfig } from '../src/config.js';
import { PiRpcClient } from '../src/rpc.js';
import { PiRuntime } from '../src/runtime.js';

const FAKE_PI_SCRIPT = fileURLToPath(
  new URL('./helpers/fake-pi-rpc.mjs', import.meta.url),
);

async function createFakeBin(dir: string): Promise<string> {
  if (process.platform === 'win32') {
    const cmdPath = join(dir, 'fake-pi.cmd');
    await writeFile(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${FAKE_PI_SCRIPT}" %*\r\n`,
      'utf8',
    );
    return cmdPath;
  }
  const shPath = join(dir, 'fake-pi');
  await writeFile(
    shPath,
    `#!/usr/bin/env sh\nexec "${process.execPath}" "${FAKE_PI_SCRIPT}" "$@"\n`,
    'utf8',
  );
  await chmod(shPath, 0o755);
  return shPath;
}

function testPaths(root: string): AgentRuntimePathContext {
  return {
    cacheDir: () => join(root, 'cache'),
    logsDir: () => join(root, 'logs'),
    runtimeSocketDirs: () => [],
  };
}

const silentLogger: DreamuxLogger = {
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function collectJsonLines(stream: PassThrough): Record<string, unknown>[] {
  const sent: Record<string, unknown>[] = [];
  let buf = '';
  stream.on('data', (chunk: Buffer | string) => {
    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let idx = buf.indexOf('\n');
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.length > 0) {
        sent.push(JSON.parse(line) as Record<string, unknown>);
      }
      idx = buf.indexOf('\n');
    }
  });
  return sent;
}

describe('PiRpcClient and PiRuntime edge-case regressions (Round 2)', () => {
  it('marks handshake complete synchronously on get_state ACK so a same-chunk dialog is cancelled instead of failing startup (R2-B4)', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const sent = collectJsonLines(stdin);
    const fatalErrors: Error[] = [];
    const rpc = new PiRpcClient(
      stdin,
      stdout,
      () => undefined,
      silentLogger,
      (err) => fatalErrors.push(err),
    );

    const statePromise = rpc.getState();
    await new Promise((r) => setTimeout(r, 10));
    const getStateCmd = sent[0]!;
    expect(getStateCmd['type']).toBe('get_state');

    // Emit get_state success response AND a live dialog in ONE stdout chunk.
    stdout.write(
      `${JSON.stringify({
        id: getStateCmd['id'],
        type: 'response',
        command: 'get_state',
        success: true,
        data: {
          sessionId: 'sess-same-chunk',
          sessionFile: '/tmp/sess-same-chunk.jsonl',
          isStreaming: false,
          model: { id: 'm', provider: 'p', contextWindow: 100000 },
        },
      })}\n${JSON.stringify({
        type: 'extension_ui_request',
        id: 'dlg-live-1',
        method: 'confirm',
        title: 'Proceed?',
      })}\n`,
    );

    const state = await statePromise;
    expect(state.sessionId).toBe('sess-same-chunk');
    expect(rpc.isClosed).toBe(false);
    expect(fatalErrors).toEqual([]);
    await new Promise((r) => setTimeout(r, 10));
    expect(sent).toContainEqual({
      type: 'extension_ui_response',
      id: 'dlg-live-1',
      cancelled: true,
    });
    rpc.closeForStop();
  });

  it('seeds get_session_stats synchronously so a same-chunk entry_appended usage event is not overwritten', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const sent = collectJsonLines(stdin);
    const events: AgentRuntimeEvent[] = [];
    const rpc = new PiRpcClient(
      stdin,
      stdout,
      (event) => events.push(event),
      silentLogger,
    );

    const seedPromise = rpc.seedUsageFromStats();
    await new Promise((r) => setTimeout(r, 10));
    const statsCmd = sent[0]!;
    expect(statsCmd['type']).toBe('get_session_stats');

    // Deliver get_session_stats response AND a trailing entry_appended usage
    // event in ONE stdout chunk, followed by a live turn.
    stdout.write(
      `${JSON.stringify({
        id: statsCmd['id'],
        type: 'response',
        command: 'get_session_stats',
        success: true,
        data: {
          tokens: {
            input: 500,
            output: 20,
            cacheRead: 500,
            cacheWrite: 0,
            total: 1_020,
          },
          contextUsage: { tokens: 1_000, contextWindow: 200_000 },
        },
      })}\n${JSON.stringify({
        type: 'entry_appended',
        entry: {
          type: 'usage',
          usage: {
            input: 0,
            output: 100,
            cacheRead: 8_000,
            cacheWrite: 0,
            totalTokens: 8_100,
          },
        },
      })}\n`,
    );
    await seedPromise;

    const submission = rpc.submit({ text: 'hello', trigger: 'user' });
    await new Promise((r) => setTimeout(r, 10));
    const promptCmd = sent[1]!;
    expect(promptCmd['type']).toBe('prompt');
    stdout.write(
      `${JSON.stringify({
        id: promptCmd['id'],
        type: 'response',
        command: 'prompt',
        success: true,
      })}\n${JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'hi' }],
          durationMs: 1_000,
          usage: {
            input: 1_000,
            output: 25,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 1_025,
          },
        },
      })}\n${JSON.stringify({ type: 'agent_settled', aborted: false })}\n`,
    );
    const adm = await submission;
    expect(adm.status).toBe('submitted');
    if (adm.status === 'submitted') {
      await adm.submission.settled;
    }

    const usage = events.find((e) => e.kind === 'token.usage');
    expect(usage).toEqual({
      kind: 'token.usage',
      occurredAt: expect.any(Number),
      id: expect.stringMatching(/^pi-[0-9a-f]{8}-turn-1$/),
      inputTokens: 10_000,
      outputTokens: 145,
      context: { usedTokens: 1_025, windowTokens: 200_000 },
      cache: { cachedTokens: 8_500, cacheBaseTokens: 10_000 },
      speed: { outputTokens: 25, generationMs: 1_000 },
    });
    rpc.closeForStop();
  });

  it('settles cleared queued inputs as stopped on clear_queue confirmation even if active run finishes naturally before abort arrives (R2-B1, R3-B1)', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const sent = collectJsonLines(stdin);
    const rpc = new PiRpcClient(stdin, stdout, () => undefined, silentLogger);

    const pA = rpc.submit({ text: 'A', trigger: 'user' });
    await new Promise((r) => setTimeout(r, 10));
    stdout.write(
      `${JSON.stringify({
        id: sent[0]!['id'],
        type: 'response',
        command: 'prompt',
        success: true,
        data: { disposition: 'started' },
      })}\n${JSON.stringify({ type: 'agent_start' })}\n`,
    );
    const admA = await pA;

    const pB = rpc.submit({ text: 'B', trigger: 'completion' });
    await new Promise((r) => setTimeout(r, 10));
    stdout.write(
      `${JSON.stringify({
        id: sent[1]!['id'],
        type: 'response',
        command: 'prompt',
        success: true,
        data: { disposition: 'queued' },
      })}\n`,
    );
    const admB = await pB;
    expect(admA.status).toBe('submitted');
    expect(admB.status).toBe('submitted');
    if (admA.status !== 'submitted' || admB.status !== 'submitted') return;

    // Trigger abort and immediately queue submit C while abort is in flight.
    const abortPromise = rpc.abort();
    const pC = rpc.submit({ text: 'C', trigger: 'user' });
    await new Promise((r) => setTimeout(r, 10));

    // Must send clear_queue FIRST and keep C gated.
    expect(sent.map((c) => c['type'])).toEqual([
      'prompt',
      'prompt',
      'clear_queue',
    ]);

    // Pi confirms B was removed from followUp queue; BEFORE abort is even
    // processed, A naturally completes in a separate chunk!
    stdout.write(
      `${JSON.stringify({
        id: sent[2]!['id'],
        type: 'response',
        command: 'clear_queue',
        success: true,
        data: { steering: [], followUp: ['B'] },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 10));
    // Now abort is sent; C is still gated.
    expect(sent.map((c) => c['type'])).toEqual([
      'prompt',
      'prompt',
      'clear_queue',
      'abort',
    ]);

    // A naturally finishes BEFORE abort arrives at Pi -> A completes with
    // 'only A', while B was already settled as stopped by clear_queue!
    stdout.write(
      `${JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'only A' }],
          stopReason: 'stop',
        },
      })}\n${JSON.stringify({ type: 'agent_settled', aborted: false })}\n${JSON.stringify(
        {
          id: sent[3]!['id'],
          type: 'response',
          command: 'abort',
          success: true,
        },
      )}\n`,
    );
    await abortPromise;
    await new Promise((r) => setTimeout(r, 10));

    expect(await admA.submission.settled).toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'only A' },
    });
    expect(await admB.submission.settled).toEqual({ kind: 'stopped' });

    // Only after both clear_queue and abort finish is prompt C written.
    expect(sent.map((c) => c['type'])).toEqual([
      'prompt',
      'prompt',
      'clear_queue',
      'abort',
      'prompt',
    ]);
    expect(sent[4]!['message']).toBe('C');
    stdout.write(
      `${JSON.stringify({
        id: sent[4]!['id'],
        type: 'response',
        command: 'prompt',
        success: true,
        data: { disposition: 'started' },
      })}\n`,
    );
    expect((await pC).status).toBe('submitted');
    rpc.closeForStop();
  });

  it('delivers clear_queue and abort immediately even while an extension command awaits ctx.waitForIdle() in prompt() (R2-B2)', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const sent = collectJsonLines(stdin);
    const rpc = new PiRpcClient(stdin, stdout, () => undefined, silentLogger);

    const pA = rpc.submit({ text: 'long-A', trigger: 'user' });
    await new Promise((r) => setTimeout(r, 10));
    stdout.write(
      `${JSON.stringify({
        id: sent[0]!['id'],
        type: 'response',
        command: 'prompt',
        success: true,
        data: { disposition: 'started' },
      })}\n${JSON.stringify({ type: 'agent_start' })}\n`,
    );
    await pA;

    // Extension slash command `/wait-idle` holds its prompt admission ACK until A settles.
    const pExt = rpc.submit({ text: '/wait-idle', trigger: 'user' });
    await new Promise((r) => setTimeout(r, 10));
    expect(sent.map((c) => c['type'])).toEqual(['prompt', 'prompt']);

    // abort() must NOT wait behind `/wait-idle`'s admission ACK.
    const abortPromise = rpc.abort();
    await new Promise((r) => setTimeout(r, 10));
    expect(sent.map((c) => c['type'])).toEqual([
      'prompt',
      'prompt',
      'clear_queue',
    ]);

    stdout.write(
      `${JSON.stringify({
        id: sent[2]!['id'],
        type: 'response',
        command: 'clear_queue',
        success: true,
        data: { steering: [], followUp: [] },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(sent.map((c) => c['type'])).toEqual([
      'prompt',
      'prompt',
      'clear_queue',
      'abort',
    ]);

    // Aborting A unblocks `/wait-idle`, which responds `handled`.
    stdout.write(
      `${JSON.stringify({ type: 'agent_settled', aborted: true })}\n${JSON.stringify(
        {
          id: sent[3]!['id'],
          type: 'response',
          command: 'abort',
          success: true,
        },
      )}\n${JSON.stringify({
        id: sent[1]!['id'],
        type: 'response',
        command: 'prompt',
        success: true,
        data: { disposition: 'handled' },
      })}\n`,
    );

    await abortPromise;
    expect(await pExt).toEqual({ status: 'appended' });
    rpc.closeForStop();
  });

  it('keeps new submissions gated when clear_queue fails before abort responds, and preserves the original error (R3-B1)', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const sent = collectJsonLines(stdin);
    const rpc = new PiRpcClient(stdin, stdout, () => undefined, silentLogger);

    const pA = rpc.submit({ text: 'A', trigger: 'user' });
    await new Promise((r) => setTimeout(r, 10));
    stdout.write(
      `${JSON.stringify({
        id: sent[0]!['id'],
        type: 'response',
        command: 'prompt',
        success: true,
        data: { disposition: 'started' },
      })}\n${JSON.stringify({ type: 'agent_start' })}\n`,
    );
    await pA;

    const abortPromise = rpc.abort();
    const pC = rpc.submit({ text: 'C', trigger: 'user' });
    await new Promise((r) => setTimeout(r, 10));
    expect(sent.map((c) => c['type'])).toEqual(['prompt', 'clear_queue']);

    // Reject clear_queue -> abort must STILL be sent while C stays gated.
    stdout.write(
      `${JSON.stringify({
        id: sent[1]!['id'],
        type: 'response',
        command: 'clear_queue',
        success: false,
        error: 'clear_queue rejected',
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 15));

    expect(sent.map((c) => c['type'])).toEqual([
      'prompt',
      'clear_queue',
      'abort',
    ]);

    stdout.write(
      `${JSON.stringify({ type: 'agent_settled', aborted: true })}\n${JSON.stringify(
        {
          id: sent[2]!['id'],
          type: 'response',
          command: 'abort',
          success: true,
        },
      )}\n`,
    );
    await expect(abortPromise).rejects.toThrow('clear_queue rejected');
    await new Promise((r) => setTimeout(r, 10));

    // Now C is released.
    expect(sent.map((c) => c['type'])).toEqual([
      'prompt',
      'clear_queue',
      'abort',
      'prompt',
    ]);
    stdout.write(
      `${JSON.stringify({
        id: sent[3]!['id'],
        type: 'response',
        command: 'prompt',
        success: true,
        data: { disposition: 'started' },
      })}\n`,
    );
    expect((await pC).status).toBe('submitted');
    rpc.closeForStop();
  });

  it('prevents an agent_settled extension continuation from consuming stopped steering inputs even with a 65.4 KB prompt in the pipe (R3-B1)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dreamux-pi-r3b1-pipe-'));
    tempDirs.push(root);
    const events: AgentRuntimeEvent[] = [];
    const bin = await createFakeBin(root);
    const runtime = new PiRuntime({
      config: {
        ...defaultPiConfig(),
        bin,
        extra_env: {
          PI_CODING_AGENT_DIR: join(root, 'agent'),
          FAKE_PI_EXTENSION_CONTINUE_ON_ABORT: '1',
        },
      },
      cwd: root,
      identity: { runtimeId: 'pi-r3b1-pipe', sessionId: null },
      mcpServers: [],
      skillSources: [],
      disabledFeatures: [],
      paths: testPaths(root),
      logger: silentLogger,
      events: (e) => events.push(e),
      state: { publish: async () => undefined },
    });
    await runtime.start();

    const a = await runtime.submit({ text: 'SLOW:5000', trigger: 'user' });
    const b = await runtime.submit({
      text: 'stopped-steer-B',
      trigger: 'user',
    });
    expect(a.status).toBe('submitted');
    expect(b.status).toBe('submitted');
    if (a.status !== 'submitted' || b.status !== 'submitted') return;

    // Submit a 65.4 KB prompt C, let its stdin write start (before its ACK
    // returns) so the OS pipe buffer is occupied, then interrupt immediately.
    const largeC = runtime.submit({
      text: `C:${'x'.repeat(65_400)}`,
      trigger: 'user',
    });
    await Promise.resolve();
    await Promise.resolve();
    await runtime.interrupt();
    const admC = await largeC;
    expect(await a.submission.settled).toEqual({ kind: 'stopped' });
    expect(await b.submission.settled).toEqual({ kind: 'stopped' });
    if (admC.status === 'submitted') {
      expect(await admC.submission.settled).toEqual({ kind: 'stopped' });
    }

    // Wait for the extension's continuation turn triggered on agent_settled.
    await new Promise((r) => setTimeout(r, 80));
    const results = events
      .filter(
        (e): e is Extract<AgentRuntimeEvent, { kind: 'turn.result' }> =>
          e.kind === 'turn.result',
      )
      .map((e) =>
        e.completion.status === 'completed' ? e.completion.resultText : null,
      );
    // Extension continuation ran with an EMPTY steering queue (B and C were never consumed).
    expect(results).toEqual(['ext-continuation:queue=']);
    await runtime.stop();
  });

  it('propagates stdout error during get_session_stats into PiRuntime startup failure without publishing ready (R2-B3)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dreamux-pi-r2b3-'));
    tempDirs.push(root);
    const states: AgentRuntimeStateUpdate[] = [];
    const events: AgentRuntimeEvent[] = [];

    const fakeStdin = new PassThrough();
    const fakeStdout = new PassThrough();
    const fakeStderr = new PassThrough();
    const fakeProc = Object.assign(new EventEmitter(), {
      stdin: fakeStdin,
      stdout: fakeStdout,
      stderr: fakeStderr,
      pid: 99999,
      kill: () => true,
    });
    const sent = collectJsonLines(fakeStdin);

    vi.spyOn(SupervisedChild.prototype, 'start').mockResolvedValue(
      fakeProc as never,
    );
    vi.spyOn(SupervisedChild.prototype, 'stop').mockResolvedValue(undefined);

    const runtime = new PiRuntime({
      config: defaultPiConfig(),
      cwd: root,
      identity: { runtimeId: 'pi-r2b3', sessionId: null },
      mcpServers: [],
      skillSources: [],
      disabledFeatures: [],
      paths: testPaths(root),
      logger: silentLogger,
      events: (e) => events.push(e),
      state: {
        publish: async (u) => {
          states.push(u);
        },
      },
    });

    const startPromise = runtime.start();
    // Wait for get_state command, reply OK, then inject stdout error during get_session_stats.
    await new Promise((r) => setTimeout(r, 25));
    const getStateCmd = sent.find((c) => c['type'] === 'get_state')!;
    fakeStdout.write(
      `${JSON.stringify({
        id: getStateCmd['id'],
        type: 'response',
        command: 'get_state',
        success: true,
        data: {
          sessionId: 'sess-r2b3',
          sessionFile: join(root, 'sess-r2b3.jsonl'),
          isStreaming: false,
          model: { id: 'm', provider: 'p', contextWindow: 100000 },
        },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 25));
    expect(sent.some((c) => c['type'] === 'get_session_stats')).toBe(true);
    fakeStdout.emit('error', new Error('simulated stdout EIO'));

    await expect(startPromise).rejects.toThrow(/simulated stdout EIO/);
    expect(
      states.some((s) => s.kind === 'status' && s.status === 'ready'),
    ).toBe(false);
    expect(
      states.some((s) => s.kind === 'status' && s.status === 'degraded'),
    ).toBe(true);
  });

  it('publishes degraded and stops accepting submissions when stdout errors while ready (R2-B3)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dreamux-pi-r2b3-live-'));
    tempDirs.push(root);
    const states: AgentRuntimeStateUpdate[] = [];
    const fakeStdin = new PassThrough();
    const fakeStdout = new PassThrough();
    const fakeStderr = new PassThrough();
    const fakeProc = Object.assign(new EventEmitter(), {
      stdin: fakeStdin,
      stdout: fakeStdout,
      stderr: fakeStderr,
      pid: 99998,
      kill: () => true,
    });
    const sent = collectJsonLines(fakeStdin);

    vi.spyOn(SupervisedChild.prototype, 'start').mockResolvedValue(
      fakeProc as never,
    );
    vi.spyOn(SupervisedChild.prototype, 'stop').mockResolvedValue(undefined);

    const runtime = new PiRuntime({
      config: defaultPiConfig(),
      cwd: root,
      identity: { runtimeId: 'pi-r2b3-live', sessionId: null },
      mcpServers: [],
      skillSources: [],
      disabledFeatures: [],
      paths: testPaths(root),
      logger: silentLogger,
      events: () => undefined,
      state: {
        publish: async (u) => {
          states.push(u);
        },
      },
    });

    const startPromise = runtime.start();
    await new Promise((r) => setTimeout(r, 20));
    const getStateCmd = sent.find((c) => c['type'] === 'get_state')!;
    fakeStdout.write(
      `${JSON.stringify({
        id: getStateCmd['id'],
        type: 'response',
        command: 'get_state',
        success: true,
        data: {
          sessionId: 'sess-r2b3-live',
          sessionFile: join(root, 'sess-r2b3-live.jsonl'),
          isStreaming: false,
          model: { id: 'm', provider: 'p', contextWindow: 100000 },
        },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 20));
    const statsCmd = sent.find((c) => c['type'] === 'get_session_stats')!;
    fakeStdout.write(
      `${JSON.stringify({
        id: statsCmd['id'],
        type: 'response',
        command: 'get_session_stats',
        success: true,
        data: { sessionId: 'sess-r2b3-live', tokens: {}, contextUsage: null },
      })}\n`,
    );
    await startPromise;
    expect(states.at(-1)).toEqual({ kind: 'status', status: 'ready' });

    fakeStdout.emit('error', new Error('live stream EPIPE'));
    await new Promise((r) => setTimeout(r, 20));
    expect(states.at(-1)).toEqual({
      kind: 'status',
      status: 'degraded',
      lastError: 'live stream EPIPE',
    });
    const afterErr = await runtime.submit({ text: 'after-error' });
    expect(afterErr.status).toBe('failed');
  });

  it('calls native child.stop() once per public stop() and publishes stopped on clean retry (R2-N1)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dreamux-pi-r2n1-'));
    tempDirs.push(root);
    const states: AgentRuntimeStateUpdate[] = [];
    const bin = await createFakeBin(root);
    const runtime = new PiRuntime({
      config: {
        ...defaultPiConfig(),
        bin,
        extra_env: { PI_CODING_AGENT_DIR: join(root, 'agent') },
      },
      cwd: root,
      identity: { runtimeId: 'pi-r2n1', sessionId: null },
      mcpServers: [],
      skillSources: [],
      disabledFeatures: [],
      paths: testPaths(root),
      logger: silentLogger,
      events: () => undefined,
      state: {
        publish: async (u) => {
          states.push(u);
        },
      },
    });
    await runtime.start();

    const originalStop = SupervisedChild.prototype.stop;
    let calls = 0;
    const stopSpy = vi
      .spyOn(SupervisedChild.prototype, 'stop')
      .mockImplementation(async function (this: SupervisedChild) {
        calls += 1;
        if (calls === 1) {
          throw new Error('transient kill failure');
        }
        return originalStop.call(this);
      });

    // First public stop(): invokes native stop() ONCE and rejects without publishing stopped.
    await expect(runtime.stop()).rejects.toThrow('transient kill failure');
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(
      states.some((s) => s.kind === 'status' && s.status === 'stopped'),
    ).toBe(false);

    // Retry public stop(): invokes native stop() ONCE more on the retained child and publishes stopped.
    await runtime.stop();
    expect(stopSpy).toHaveBeenCalledTimes(2);
    expect(states.at(-1)).toEqual({ kind: 'status', status: 'stopped' });
  });

  it('does not invoke native child.stop() a second time from start rollback when stop() overlaps start() (R3-N1)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dreamux-pi-r3n1-'));
    tempDirs.push(root);
    const states: AgentRuntimeStateUpdate[] = [];
    const bin = await createFakeBin(root);
    let releaseSessionPublish!: () => void;
    let sessionPublishReached!: () => void;
    const reachedPromise = new Promise<void>((r) => {
      sessionPublishReached = r;
    });
    const gatePromise = new Promise<void>((r) => {
      releaseSessionPublish = r;
    });

    const runtime = new PiRuntime({
      config: {
        ...defaultPiConfig(),
        bin,
        extra_env: { PI_CODING_AGENT_DIR: join(root, 'agent') },
      },
      cwd: root,
      identity: { runtimeId: 'pi-r3n1', sessionId: null },
      mcpServers: [],
      skillSources: [],
      disabledFeatures: [],
      paths: testPaths(root),
      logger: silentLogger,
      events: () => undefined,
      state: {
        publish: async (u) => {
          states.push(u);
          if (u.kind === 'session') {
            sessionPublishReached();
            await gatePromise;
          }
        },
      },
    });

    const originalStop = SupervisedChild.prototype.stop;
    let calls = 0;
    const stopSpy = vi
      .spyOn(SupervisedChild.prototype, 'stop')
      .mockImplementation(async function (this: SupervisedChild) {
        calls += 1;
        if (calls === 1) {
          throw new Error('overlap kill failure');
        }
        return originalStop.call(this);
      });

    const startPromise = runtime.start();
    await reachedPromise;

    const stopPromise = runtime.stop();
    await new Promise((r) => setTimeout(r, 20));
    releaseSessionPublish();

    await expect(startPromise).rejects.toThrow();
    await expect(stopPromise).rejects.toThrow('overlap kill failure');
    // Rollback must NOT have called child.stop() a second time while stop() owned teardown.
    expect(stopSpy).toHaveBeenCalledTimes(1);

    // Explicit retry stop() terminates the retained child cleanly and publishes stopped.
    await runtime.stop();
    expect(stopSpy).toHaveBeenCalledTimes(2);
    expect(states.at(-1)).toEqual({ kind: 'status', status: 'stopped' });
  });
});

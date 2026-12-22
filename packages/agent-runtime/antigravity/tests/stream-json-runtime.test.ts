import {
  chmod,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  AgentRuntimeCreateContext,
  AgentRuntimeEvent,
  AgentRuntimeStateUpdate,
  DreamuxLogger,
  JsonSchema,
} from '@excitedjs/dreamux-types';
import { SupervisedChild } from '@excitedjs/dreamux-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  defaultAntigravityConfig,
  type AntigravityConfig,
} from '../src/config.js';
import {
  encodeUserMessage,
  LineBuffer,
  parseStreamEvent,
} from '../src/stream-json/protocol.js';
import { StreamJsonRuntime } from '../src/stream-json/runtime.js';

const logger: DreamuxLogger = {
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => logger,
};

const SCHEMA: JsonSchema = {
  type: 'object',
  properties: { answer: { type: 'integer' } },
  required: ['answer'],
  additionalProperties: false,
};

async function waitForFile(path: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = await readFile(path, 'utf8');
      if (content.length > 0) return content;
    } catch {
      // Keep waiting until the child writes its synchronization marker.
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${path}`);
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
}

describe('Antigravity stream-json protocol', () => {
  it('frames incremental chunks with LF/CRLF and flushes trailing lines', () => {
    const buffer = new LineBuffer();
    expect(buffer.push('{"a":1}\r\n\n{"b":')).toEqual(['{"a":1}']);
    expect(buffer.push('2}')).toEqual([]);
    expect(buffer.flush()).toBe('{"b":2}');
    expect(buffer.flush()).toBeNull();
  });

  it('encodes user messages as NDJSON', () => {
    const encoded = encodeUserMessage('hello\nworld');
    expect(encoded.endsWith('\n')).toBe(true);
    expect(JSON.parse(encoded)).toEqual({
      event: 'user',
      message: { content: 'hello\nworld' },
    });
  });

  it('parses init, result, unknown, and malformed lines forward-tolerantly', () => {
    expect(
      parseStreamEvent(
        JSON.stringify({ event: 'init', conversation_id: 'conv-1', init: {} }),
      ),
    ).toEqual({ kind: 'init', conversationId: 'conv-1' });

    expect(
      parseStreamEvent(
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-1',
            status: 'SUCCESS',
            response: 'free text that must not be preferred',
            structured_output: { answer: 42 },
          },
        }),
      ),
    ).toEqual({
      kind: 'result',
      conversationId: 'conv-1',
      status: 'SUCCESS',
      finishedReason: null,
      error: null,
      hasStructuredOutput: true,
      structuredOutputJson: '{"answer":42}',
    });

    expect(
      parseStreamEvent(
        JSON.stringify({
          event: 'result',
          result: {
            conversation_id: '',
            status: 'ERROR',
            finished_reason: 'error',
            error: 'boom',
          },
        }),
      ),
    ).toEqual({
      kind: 'result',
      conversationId: null,
      status: 'ERROR',
      finishedReason: 'error',
      error: 'boom',
      hasStructuredOutput: false,
      structuredOutputJson: null,
    });

    expect(
      parseStreamEvent(
        JSON.stringify({
          event: 'step_update',
          step_update: { step_index: 1 },
        }),
      ),
    ).toEqual({ kind: 'other', event: 'step_update' });

    expect(parseStreamEvent('not json')).toEqual({
      kind: 'parse_error',
      raw: 'not json',
    });
  });
});

describe('StreamJsonRuntime', () => {
  let root = '';
  let runtime: StreamJsonRuntime | null = null;
  let events: AgentRuntimeEvent[] = [];
  let states: AgentRuntimeStateUpdate[] = [];
  const detachedPids: number[] = [];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dreamux-agy-stream-json-'));
    events = [];
    states = [];
    runtime = null;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await runtime?.stop().catch(() => undefined);
    for (const pid of detachedPids.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
    await rm(root, { recursive: true, force: true });
  });

  async function writeFakeCli(body: string): Promise<string> {
    const script = join(root, 'fake-agy.mjs');
    await writeFile(script, `#!/usr/bin/env node\n${body}\n`, { mode: 0o700 });
    await chmod(script, 0o700);
    if (process.platform === 'win32') {
      const shim = join(root, 'fake-agy.cmd');
      await writeFile(
        shim,
        '@ECHO off\r\nSET dp0=%~dp0\r\nSET "_prog=node.exe"\r\n"%_prog%" "%dp0%\\fake-agy.mjs" %*\r\n',
      );
      return shim;
    }
    return script;
  }

  function createRuntime(options: {
    bin: string;
    sessionId?: string | null;
    config?: Partial<AntigravityConfig>;
    skillAddDir?: string | null;
    publish?: (update: AgentRuntimeStateUpdate) => Promise<void>;
    onEvent?: (event: AgentRuntimeEvent) => void;
  }): StreamJsonRuntime {
    const config: AntigravityConfig = {
      ...defaultAntigravityConfig(),
      transport: 'acp',
      bin: options.bin,
      ...options.config,
    };
    const context: AgentRuntimeCreateContext<AntigravityConfig> = {
      identity: {
        runtimeId: 'stream-test',
        sessionId: options.sessionId ?? null,
      },
      config,
      cwd: root,
      mcpServers: [],
      skillSources: [],
      disabledFeatures: [],
      outputSchema: SCHEMA,
      paths: {
        cacheDir: () => join(root, 'cache'),
        logsDir: () => join(root, 'logs'),
        runtimeSocketDirs: () => [],
      },
      state: {
        async publish(update) {
          if (options.publish) {
            await options.publish(update);
          } else {
            states.push(update);
          }
        },
      },
      events: (event) => {
        events.push(event);
        options.onEvent?.(event);
      },
      logger,
    };
    runtime = new StreamJsonRuntime(
      context,
      {
        nativeLogPath: join(root, 'logs', 'native.log'),
        skillAddDir: options.skillAddDir ?? null,
      },
      SCHEMA,
    );
    return runtime;
  }

  it('forwards CLI flags, cwd, env, publishes sessionId before turn.result and settlement, and returns structured_output across multiple turns', async () => {
    const argsFile = join(root, 'captured-args.json');
    const bin = await writeFakeCli(`
      import { writeFileSync } from 'node:fs';
      import { createInterface } from 'node:readline';
      writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify({
        argv: process.argv.slice(2),
        envValue: process.env.TEST_EXTRA_ENV ?? null,
        cwd: process.cwd(),
      }));
      let turn = 0;
      const rl = createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        turn += 1;
        if (turn === 1) {
          process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-fresh-1', init: {} }) + '\\n');
        }
        process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_index: turn, state: 'DONE', step_type: 'agent_response' } }) + '\\n');
        process.stdout.write(JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-fresh-1',
            status: 'SUCCESS',
            response: 'ignored prose',
            structured_output: { answer: turn * 10, prompt: msg.message.content },
          },
        }) + '\\n');
      });
    `);

    const timeline: string[] = [];
    const rt = createRuntime({
      bin,
      skillAddDir: join(root, 'add-dir'),
      config: {
        model: 'gemini-4-neon-high',
        effort: 'high',
        extra_args: ['--extra-flag', 'val'],
        extra_env: { TEST_EXTRA_ENV: 'public-value' },
      },
      async publish(update) {
        if (update.kind === 'session') {
          await new Promise((resolve) => setTimeout(resolve, 40));
          timeline.push(`session:${update.sessionId}`);
        }
        states.push(update);
      },
      onEvent(event) {
        if (event.kind === 'turn.result' && timeline.length <= 2) {
          timeline.push('turn.result');
        }
      },
    });

    const outcome = await rt.start();
    expect(outcome).toEqual({ continuity: 'fresh' });
    expect(states).toEqual([
      { kind: 'status', status: 'starting' },
      { kind: 'status', status: 'ready' },
    ]);

    const first = await rt.submit({ text: 'first prompt' });
    const second = await rt.submit({ text: 'second prompt' });
    expect(first.status).toBe('submitted');
    expect(second.status).toBe('submitted');
    if (first.status !== 'submitted' || second.status !== 'submitted') return;

    const firstSettled = await first.submission.settled;
    timeline.push('first-settled');
    const secondSettled = await second.submission.settled;

    expect(timeline).toEqual([
      'session:conv-fresh-1',
      'turn.result',
      'first-settled',
    ]);
    expect(firstSettled).toEqual({
      kind: 'completion',
      completion: {
        status: 'completed',
        resultText: JSON.stringify({ answer: 10, prompt: 'first prompt' }),
      },
    });
    expect(secondSettled).toEqual({
      kind: 'completion',
      completion: {
        status: 'completed',
        resultText: JSON.stringify({ answer: 20, prompt: 'second prompt' }),
      },
    });

    const turnResults = events.filter((event) => event.kind === 'turn.result');
    expect(turnResults).toHaveLength(2);
    expect(turnResults[0]).toEqual({
      kind: 'turn.result',
      completion: (firstSettled as { kind: 'completion'; completion: unknown })
        .completion,
    });

    const captured = JSON.parse(await readFile(argsFile, 'utf8')) as {
      argv: string[];
      envValue: string | null;
      cwd: string;
    };
    expect(captured.envValue).toBe('public-value');
    expect(await realpath(captured.cwd)).toBe(await realpath(root));
    expect(captured.argv).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--json-schema',
      JSON.stringify(SCHEMA),
      '--dangerously-skip-permissions',
      '--add-dir',
      join(root, 'add-dir'),
      '--log-file',
      join(root, 'logs', 'native.log'),
      '--model',
      'gemini-4-neon-high',
      '--effort',
      'high',
      '--extra-flag',
      'val',
    ]);
  });

  it('forwards --conversation and publishes prior session on resume', async () => {
    const argsFile = join(root, 'resume-args.json');
    const bin = await writeFakeCli(`
      import { writeFileSync } from 'node:fs';
      import { createInterface } from 'node:readline';
      writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
      const rl = createInterface({ input: process.stdin });
      rl.on('line', () => {
        process.stdout.write(JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-prior-9',
            status: 'SUCCESS',
            structured_output: { answer: 7 },
          },
        }) + '\\n');
      });
    `);

    const rt = createRuntime({ bin, sessionId: 'conv-prior-9' });
    expect(await rt.start()).toEqual({ continuity: 'resumed' });
    expect(states).toEqual([
      { kind: 'status', status: 'starting' },
      { kind: 'session', sessionId: 'conv-prior-9' },
      { kind: 'status', status: 'ready' },
    ]);

    const admission = await rt.submit({ text: 'follow up' });
    expect(admission.status).toBe('submitted');
    if (admission.status !== 'submitted') return;
    expect(await admission.submission.settled).toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: '{"answer":7}' },
    });

    const argv = JSON.parse(await readFile(argsFile, 'utf8')) as string[];
    const idx = argv.indexOf('--conversation');
    expect(idx).toBeGreaterThan(-1);
    expect(argv[idx + 1]).toBe('conv-prior-9');
  });

  it('rejects start() with the native JSON error when the child exits during startup', async () => {
    const bin = await writeFakeCli(`
      process.stdout.write(JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-missing',
          status: 'ERROR',
          finished_reason: 'error',
          error: 'conversation "conv-missing" not found',
        },
      }) + '\\n', () => process.exit(1));
    `);

    let childExited!: () => void;
    const onChildExit = new Promise<void>((resolve) => {
      childExited = resolve;
    });
    const realStart = SupervisedChild.prototype.start;
    vi.spyOn(SupervisedChild.prototype, 'start').mockImplementation(
      async function (this: SupervisedChild) {
        const proc = await realStart.call(this);
        const exitDone = new Promise<void>((resolve) => {
          if (proc.exitCode !== null || proc.signalCode !== null) resolve();
          else proc.once('exit', () => resolve());
        });
        const stdoutDone = new Promise<void>((resolve) => {
          if (!proc.stdout || proc.stdout.readableEnded) resolve();
          else proc.stdout.once('end', () => resolve());
        });
        void Promise.all([exitDone, stdoutDone]).then(() => childExited());
        return proc;
      },
    );

    const rt = createRuntime({
      bin,
      sessionId: 'conv-missing',
      async publish(update) {
        if (update.kind === 'session') {
          await onChildExit;
        }
        states.push(update);
      },
    });

    await expect(rt.start()).rejects.toThrow(
      'conversation "conv-missing" not found',
    );
    expect(
      states.some((s) => s.kind === 'status' && s.status === 'ready'),
    ).toBe(false);
    expect(events.some((event) => event.kind === 'turn.result')).toBe(false);
  });

  it('retains the child handle for stop() when startup rollback cannot prove termination', async () => {
    const bin = await writeFakeCli(`
      process.stderr.write('startup failure\\n', () => process.exit(1));
    `);

    let childExited!: () => void;
    const onChildExit = new Promise<void>((resolve) => {
      childExited = resolve;
    });
    const realStart = SupervisedChild.prototype.start;
    vi.spyOn(SupervisedChild.prototype, 'start').mockImplementation(
      async function (this: SupervisedChild) {
        const proc = await realStart.call(this);
        if (proc.exitCode !== null || proc.signalCode !== null) childExited();
        else proc.once('exit', () => childExited());
        return proc;
      },
    );

    const realStop = SupervisedChild.prototype.stop;
    let calls = 0;
    vi.spyOn(SupervisedChild.prototype, 'stop').mockImplementation(function (
      this: SupervisedChild,
    ) {
      calls += 1;
      if (calls <= 2) {
        return Promise.reject(new Error('process group still alive'));
      }
      return realStop.call(this);
    });

    const rt = createRuntime({
      bin,
      async publish(update) {
        if (update.kind === 'status' && update.status === 'ready') {
          await onChildExit;
        }
        states.push(update);
      },
    });

    await expect(rt.start()).rejects.toThrow(
      'Antigravity stream-json start failed and child cleanup failed',
    );
    await expect(rt.stop()).rejects.toThrow('process group still alive');
    await expect(rt.stop()).resolves.toBeUndefined();
    expect(calls).toBe(3);
  });

  it('fails loudly when SUCCESS omits structured_output instead of falling back to response text', async () => {
    const bin = await writeFakeCli(`
      import { createInterface } from 'node:readline';
      const rl = createInterface({ input: process.stdin });
      rl.on('line', () => {
        process.stdout.write(JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-missing',
            status: 'SUCCESS',
            response: '{"answer":42}',
          },
        }) + '\\n');
      });
    `);

    const rt = createRuntime({ bin });
    await rt.start();
    const admission = await rt.submit({ text: 'hi' });
    expect(admission.status).toBe('submitted');
    if (admission.status !== 'submitted') return;

    const settled = await admission.submission.settled;
    expect(settled.kind).toBe('completion');
    if (settled.kind !== 'completion') return;
    expect(settled.completion.status).toBe('failed');
    if (settled.completion.status !== 'failed') return;
    expect(settled.completion.error.message).toContain('structured_output');
  });

  it('surfaces a mid-turn ERROR result when the child stays open', async () => {
    const bin = await writeFakeCli(`
      import { createInterface } from 'node:readline';
      const rl = createInterface({ input: process.stdin });
      rl.on('line', () => {
        process.stdout.write(JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-err',
            status: 'ERROR',
            finished_reason: 'error',
            error: 'rate limit exceeded',
          },
        }) + '\\n');
      });
    `);

    const rt = createRuntime({ bin });
    await rt.start();
    const admission = await rt.submit({ text: 'run turn' });
    expect(admission.status).toBe('submitted');
    if (admission.status !== 'submitted') return;

    const settled = await admission.submission.settled;
    expect(settled.kind).toBe('completion');
    if (settled.kind !== 'completion') return;
    expect(settled.completion.status).toBe('failed');
    if (settled.completion.status !== 'failed') return;
    expect(settled.completion.error.message).toBe('rate limit exceeded');
  });

  it('fails pending turns and transitions to degraded immediately when the child crashes even if a detached grandchild holds stdout open', async () => {
    const pidFile = join(root, 'detached.pid');
    const bin = await writeFakeCli(`
      import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      import { createInterface } from 'node:readline';
      const rl = createInterface({ input: process.stdin });
      rl.once('line', () => {
        const daemon = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
          detached: true,
          stdio: 'inherit',
        });
        writeFileSync(${JSON.stringify(pidFile)}, String(daemon.pid));
        daemon.unref();
        process.exit(9);
      });
    `);

    let childStdoutDestroyed = false;
    let childStderrDestroyed = false;
    const realStart = SupervisedChild.prototype.start;
    vi.spyOn(SupervisedChild.prototype, 'start').mockImplementation(
      async function (this: SupervisedChild) {
        const proc = await realStart.call(this);
        proc.stdout?.once('close', () => {
          childStdoutDestroyed = proc.stdout?.destroyed === true;
        });
        proc.stderr?.once('close', () => {
          childStderrDestroyed = proc.stderr?.destroyed === true;
        });
        return proc;
      },
    );

    const rt = createRuntime({ bin });
    await rt.start();
    const admission = await rt.submit({ text: 'spawn detached and crash' });
    expect(admission.status).toBe('submitted');
    if (admission.status !== 'submitted') return;

    const settled = await admission.submission.settled;
    const pid = Number(await waitForFile(pidFile));
    if (Number.isInteger(pid) && pid > 0) detachedPids.push(pid);

    expect(settled.kind).toBe('failed');
    if (settled.kind !== 'failed') return;
    expect(settled.error.message).toContain('exited (9)');
    await waitUntil(() =>
      states.some((s) => s.kind === 'status' && s.status === 'degraded'),
    );
    await waitUntil(() => childStdoutDestroyed && childStderrDestroyed);
  });

  it('never emits turn.result(completed) after transportLost already failed the turn while sessionPublish was pending', async () => {
    const bin = await writeFakeCli(`
      import { createInterface } from 'node:readline';
      const rl = createInterface({ input: process.stdin });
      rl.once('line', () => {
        process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-exit-race', init: {} }) + '\\n');
        process.stdout.write(JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-exit-race',
            status: 'SUCCESS',
            structured_output: { answer: 1 },
          },
        }) + '\\n', () => {
          setTimeout(() => process.exit(7), 20);
        });
      });
    `);

    let releaseSession!: () => void;
    const sessionGate = new Promise<void>((resolve) => {
      releaseSession = resolve;
    });
    const rt = createRuntime({
      bin,
      async publish(update) {
        if (update.kind === 'session') {
          await sessionGate;
        }
        states.push(update);
      },
    });
    await rt.start();
    const admission = await rt.submit({ text: 'race exit' });
    expect(admission.status).toBe('submitted');
    if (admission.status !== 'submitted') return;

    const settled = await admission.submission.settled;
    expect(settled.kind).toBe('failed');
    releaseSession();
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(events.some((event) => event.kind === 'turn.result')).toBe(false);
    expect(
      events.some(
        (event) => event.kind === 'turn.ended' && event.status === 'completed',
      ),
    ).toBe(false);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'turn.ended',
        status: 'failed',
        reason: expect.stringContaining('exited (7)'),
      }),
    );
  });

  it('emits turn.ended(interrupted) when a state persistence failure fences an active runtime', async () => {
    const bin = await writeFakeCli(`
      import { createInterface } from 'node:readline';
      const rl = createInterface({ input: process.stdin });
      rl.on('line', () => {
        process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-persist-err', init: {} }) + '\\n');
      });
    `);

    const rt = createRuntime({
      bin,
      async publish(update) {
        if (update.kind === 'session') {
          throw new Error('disk full');
        }
        states.push(update);
      },
    });
    await rt.start();
    const admission = await rt.submit({ text: 'persist fails' });
    expect(admission.status).toBe('submitted');
    if (admission.status !== 'submitted') return;

    expect(await admission.submission.settled).toEqual({ kind: 'stopped' });
    expect(
      events.filter(
        (event) =>
          event.kind === 'turn.ended' && event.status === 'interrupted',
      ),
    ).toHaveLength(1);
    await rt.stop();
    expect(
      events.filter(
        (event) =>
          event.kind === 'turn.ended' && event.status === 'interrupted',
      ),
    ).toHaveLength(1);
  });

  it('rejects a conversation_id mismatch on resumed sessions', async () => {
    const bin = await writeFakeCli(`
      import { createInterface } from 'node:readline';
      const rl = createInterface({ input: process.stdin });
      rl.on('line', () => {
        process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-wrong', init: {} }) + '\\n');
        process.stdout.write(JSON.stringify({
          event: 'result',
          result: {
            status: 'SUCCESS',
            structured_output: { answer: 1 },
          },
        }) + '\\n');
      });
    `);

    const rt = createRuntime({ bin, sessionId: 'conv-expected' });
    await rt.start();
    const admission = await rt.submit({ text: 'check resume' });
    expect(admission.status).toBe('submitted');
    if (admission.status !== 'submitted') return;

    const settled = await admission.submission.settled;
    expect(settled.kind).toBe('completion');
    if (settled.kind !== 'completion') return;
    expect(settled.completion.status).toBe('failed');
    if (settled.completion.status !== 'failed') return;
    expect(settled.completion.error.message).toContain('pinned session');
  });

  it('handles INTERRUPTED result without emitting turn.result', async () => {
    const bin = await writeFakeCli(`
      import { createInterface } from 'node:readline';
      const rl = createInterface({ input: process.stdin });
      rl.on('line', () => {
        process.stdout.write(JSON.stringify({
          event: 'result',
          result: {
            conversation_id: 'conv-int',
            status: 'INTERRUPTED',
            finished_reason: 'interrupted',
          },
        }) + '\\n');
      });
    `);

    const rt = createRuntime({ bin });
    await rt.start();
    const admission = await rt.submit({ text: 'cancel me' });
    expect(admission.status).toBe('submitted');
    if (admission.status !== 'submitted') return;

    expect(await admission.submission.settled).toEqual({ kind: 'stopped' });
    expect(events.some((event) => event.kind === 'turn.result')).toBe(false);
    expect(
      events.some(
        (event) =>
          event.kind === 'turn.ended' && event.status === 'interrupted',
      ),
    ).toBe(true);
  });

  it('interrupt() returns idle when idle and rejects loudly when a turn is active', async () => {
    const bin = await writeFakeCli(`
      import { createInterface } from 'node:readline';
      const rl = createInterface({ input: process.stdin });
      rl.on('line', () => {
        process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-active', init: {} }) + '\\n');
      });
    `);

    const rt = createRuntime({ bin });
    await rt.start();
    expect(await rt.interrupt()).toEqual({ status: 'idle' });

    const admission = await rt.submit({ text: 'active turn' });
    expect(admission.status).toBe('submitted');
    if (admission.status !== 'submitted') return;

    await waitUntil(() => states.some((s) => s.kind === 'session'));
    await expect(rt.interrupt()).rejects.toThrow(
      'does not support mid-turn interrupt',
    );
  });

  it('stop() during an active turn converges pending submissions and transitions through stopping to stopped', async () => {
    const bin = await writeFakeCli(`
      import { createInterface } from 'node:readline';
      const rl = createInterface({ input: process.stdin });
      rl.on('line', () => {
        process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-stop', init: {} }) + '\\n');
      });
    `);

    const rt = createRuntime({ bin });
    await rt.start();
    const admission = await rt.submit({ text: 'never finishes' });
    expect(admission.status).toBe('submitted');
    if (admission.status !== 'submitted') return;

    await rt.stop();
    expect(await admission.submission.settled).toEqual({ kind: 'stopped' });
    expect(
      states.map((s) => (s.kind === 'status' ? s.status : s.kind)),
    ).toEqual(
      expect.arrayContaining(['starting', 'ready', 'stopping', 'stopped']),
    );
    expect(await rt.submit({ text: 'after stop' })).toEqual({
      status: 'stopped',
    });
  });

  it('converges pending turns on state lease revocation and retries retained child cleanup in stop() after transient fence teardown failure', async () => {
    const bin = await writeFakeCli(`
      import { createInterface } from 'node:readline';
      const rl = createInterface({ input: process.stdin });
      rl.on('line', () => {
        process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv-revoked', init: {} }) + '\\n');
        setTimeout(() => {
          process.stdout.write(JSON.stringify({
            event: 'result',
            result: { conversation_id: 'conv-revoked', status: 'SUCCESS', structured_output: { answer: 1 } },
          }) + '\\n');
        }, 100);
      });
    `);

    const realStop = SupervisedChild.prototype.stop;
    let stopCalls = 0;
    vi.spyOn(SupervisedChild.prototype, 'stop').mockImplementation(function (
      this: SupervisedChild,
    ) {
      stopCalls += 1;
      if (stopCalls <= 2) {
        return Promise.reject(new Error('transient cleanup failure'));
      }
      return realStop.call(this);
    });

    const rt = createRuntime({
      bin,
      async publish(update) {
        if (update.kind === 'session') {
          const error = new Error('state lease revoked');
          error.name = 'AgentRuntimeStateLeaseRevokedError';
          throw error;
        }
        states.push(update);
      },
    });
    await rt.start();
    const admission = await rt.submit({ text: 'trigger revoke' });
    expect(admission.status).toBe('submitted');
    if (admission.status !== 'submitted') return;

    expect(await admission.submission.settled).toEqual({ kind: 'stopped' });
    expect(events.some((event) => event.kind === 'turn.result')).toBe(false);
    // First public stop() retries the retained child and surfaces unproven cleanup.
    await expect(rt.stop()).rejects.toThrow('transient cleanup failure');
    // Second public stop() retries again, succeeds once cleanup converges, and clears the handle.
    await expect(rt.stop()).resolves.toBeUndefined();
    expect(stopCalls).toBe(3);
    expect(await rt.submit({ text: 'after stop' })).toEqual({
      status: 'stopped',
    });
  });

  it('fails pending turns with stderr context when the child crashes without a result', async () => {
    const bin = await writeFakeCli(`
      import { createInterface } from 'node:readline';
      const rl = createInterface({ input: process.stdin });
      rl.once('line', () => {
        process.stderr.write('fatal native failure\\n', () => process.exit(2));
      });
    `);

    const rt = createRuntime({ bin });
    await rt.start();
    const admission = await rt.submit({ text: 'crash' });
    expect(admission.status).toBe('submitted');
    if (admission.status !== 'submitted') return;

    const settled = await admission.submission.settled;
    expect(settled.kind).toBe('failed');
    if (settled.kind !== 'failed') return;
    expect(settled.error.message).toContain('fatal native failure');
  });
});

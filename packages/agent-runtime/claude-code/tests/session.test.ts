/** Real OS pipes and supervisor around synthetic native protocol fixtures. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDefaultClaudeCodeSession,
  type ClaudeCodeSession,
} from '../src/supervisor.js';
import { createClaudeCodeAgentRuntimeProvider } from '../src/provider.js';
import { defaultDispatcherClaudeCodeConfig } from '../src/config.js';
import * as supervisor from '../src/supervisor.js';
import type { ClaudeProtocolEvent } from '../src/types.js';
import type {
  RuntimeAdmission,
  RuntimeSubmission,
} from '@excitedjs/dreamux-types';

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'fake-claude-stream.mjs',
);
async function accepted(
  admission: Promise<RuntimeAdmission>,
): Promise<RuntimeSubmission> {
  const value = await admission;
  if (value.status !== 'submitted')
    throw new Error(`expected submission, got ${value.status}`);
  return value.submission;
}

describe('resident session over real pipes', () => {
  let dir: string;
  let events: ClaudeProtocolEvent[];
  let sessions: ClaudeCodeSession[];
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dreamux-cc-session-'));
    events = [];
    sessions = [];
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(sessions.map((session) => session.stop()));
    await rm(dir, { recursive: true, force: true });
  });
  function makeSession(
    mode: 'echo' | 'stall',
    onRemoteControlUrl?: (url: string) => void,
  ) {
    const session = createDefaultClaudeCodeSession({
      bin: process.execPath,
      args: [FIXTURE, mode],
      cwd: dir,
      env: process.env,
      stderrLogPath: join(dir, 'stderr.log'),
      sessionId: 'fake-sess-1',
      events: () => undefined,
      remoteControl: onRemoteControlUrl !== undefined,
      onRemoteControlUrl,
      onProtocolEvent: (event) => events.push(event),
    });
    sessions.push(session);
    return session;
  }

  it('returns admission and per-request answers, reusing one process for subsequent input', async () => {
    const session = makeSession('echo');
    await session.start();
    const a = await accepted(session.submit('hello', 'A'));
    await expect(a.settled).resolves.toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'echo:hello' },
    });
    const b = await accepted(session.submit('again', 'B'));
    await expect(b.settled).resolves.toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'echo:again' },
    });
    expect(session.isAlive()).toBe(true);
    const resultIndex = events.findIndex((event) => event.kind === 'result');
    const assistantIndex = events.findIndex(
      (event) => event.kind === 'stream' && event.line.kind === 'assistant',
    );
    expect(assistantIndex).toBeGreaterThanOrEqual(0);
    expect(assistantIndex).toBeLessThan(resultIndex);
  });

  it('keeps identical answers to separate inputs as distinct completions', async () => {
    const session = makeSession('echo');
    await session.start();
    const a = await accepted(session.submit('same'));
    const first = await a.settled;
    const b = await accepted(session.submit('same'));
    const second = await b.settled;
    expect(second).toEqual(first);
    if (first.kind !== 'completion' || second.kind !== 'completion')
      throw new Error('expected completions');
    expect(second.completion).not.toBe(first.completion);
  });

  it('admits concurrent input before either request has a result', async () => {
    const session = makeSession('stall');
    await session.start();
    const a = await accepted(session.submit('one'));
    const b = await accepted(session.submit('two'));
    expect(events.filter((event) => event.kind === 'result')).toEqual([]);
    await session.stop();
    await expect(a.settled).resolves.toEqual({ kind: 'stopped' });
    await expect(b.settled).resolves.toEqual({ kind: 'stopped' });
  });

  it('enables Remote Control independently of request settlement', async () => {
    let resolveUrl!: (url: string) => void;
    const url = new Promise<string>((resolve) => {
      resolveUrl = resolve;
    });
    const session = makeSession('echo', resolveUrl);
    await session.start();
    await expect(url).resolves.toBe('https://example.invalid/session/fake');
    expect(events.filter((event) => event.kind === 'result')).toEqual([]);
    const request = await accepted(session.submit('after control'));
    await expect(request.settled).resolves.toMatchObject({
      kind: 'completion',
      completion: { resultText: 'echo:after control' },
    });
  });

  it('keeps a silent session alive without reaping until explicitly stopped', async () => {
    const session = makeSession('stall');
    const failures: Error[] = [];
    session.setOnExit((error) => failures.push(error));
    await session.start();
    const request = await accepted(session.submit('stall'));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(failures).toHaveLength(0);
    expect(session.isAlive()).toBe(true);
    await session.stop();
    await expect(request.settled).resolves.toEqual({ kind: 'stopped' });
    expect(events.filter((event) => event.kind === 'result')).toEqual([]);
  });

  // On Windows, SupervisedChild's Job-assignment bootstrap wrapper inherits and
  // holds fd 1 open until the target exits, so a live target closing fd 1 alone
  // cannot produce parent-side stdout EOF.
  it.skipIf(process.platform === 'win32')(
    'fails pending requests and reaps a live child that closes stdout',
    async () => {
      const childSource = `
      const fs = require('node:fs');
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.once('line', () => {
        fs.closeSync(1);
      });
      setInterval(() => {}, 1000);
    `;
      const session = createDefaultClaudeCodeSession({
        bin: process.execPath,
        args: ['-e', childSource],
        cwd: dir,
        env: process.env,
        stderrLogPath: join(dir, 'stderr-eof.log'),
        sessionId: 'fake-sess-eof',
        events: () => undefined,
        remoteControl: false,
        onProtocolEvent: (event) => events.push(event),
      });
      sessions.push(session);
      const failures: Error[] = [];
      session.setOnExit((error) => failures.push(error));
      await session.start();
      const request = await accepted(session.submit('close-stdout'));
      await expect(request.settled).resolves.toMatchObject({
        kind: 'failed',
        error: expect.objectContaining({
          message: 'claude resident child closed stdout',
        }),
      });
      expect(failures).toHaveLength(1);
      expect(session.isAlive()).toBe(false);
      await expect(session.submit('after-eof')).resolves.toMatchObject({
        status: 'failed',
        error: failures[0],
      });
    },
  );
  it.each(['exit', 'stop'] as const)(
    'preserves %s intent while start awaits durable identity publication',
    async (action) => {
      // Controlled Node children exercise the production provider and supervisor.
      // The assistant envelope reports the test child's PID; this is not Claude evidence.
      const childSource = `
      process.stdin.resume();
      process.stdout.write(JSON.stringify({type:'assistant',uuid:'assistant-uuid',message:{content:[
        {type:'text',text:String(process.pid)}
      ]}})+'\\n');
    `;
      let resolvePid!: (pid: number) => void;
      const pid = new Promise<number>((resolve) => {
        resolvePid = resolve;
      });
      const nativeEnds: string[] = [];
      let notifyTeardown!: () => void;
      const teardownStarted = new Promise<void>((resolve) => {
        notifyTeardown = resolve;
      });
      let releasePublish!: () => void;
      const publication = new Promise<void>((resolve) => {
        releasePublish = resolve;
      });
      let notifyPublish!: () => void;
      const publishing = new Promise<void>((resolve) => {
        notifyPublish = resolve;
      });
      const originalSession = supervisor.createDefaultClaudeCodeSession;
      vi.spyOn(supervisor, 'createDefaultClaudeCodeSession').mockImplementation(
        (spec) => {
          const session = originalSession({
            ...spec,
            bin: process.execPath,
            args: ['-e', childSource],
            remoteControl: false,
          });
          sessions.push(session);
          return session;
        },
      );
      const provider = createClaudeCodeAgentRuntimeProvider();
      const runtime = await provider.createRuntime({
        identity: { runtimeId: 'exit-admission-test', sessionId: null },
        logger: {
          error() {},
          warn() {},
          info() {},
          debug() {},
          trace() {},
          child() {
            return this;
          },
        },
        config: defaultDispatcherClaudeCodeConfig(),
        cwd: dir,
        mcpServers: [],
        skillSources: [],
        disabledFeatures: [],
        paths: {
          cacheDir: () => dir,
          logsDir: () => dir,
          runtimeSocketDirs: () => [dir],
        },
        state: {
          publish: async (update) => {
            if (update.kind === 'session') {
              notifyPublish();
              await publication;
            }
            if (
              update.kind === 'status' &&
              (update.status === 'degraded' || update.status === 'stopping')
            ) {
              notifyTeardown();
            }
          },
        },

        events: (event) => {
          if (
            event.kind === 'turn.result' ||
            event.kind === 'session.title.changed'
          )
            return;
          if (event.kind === 'assistant.message')
            resolvePid(Number(event.text));
          if (event.kind === 'turn.ended') {
            nativeEnds.push(event.status);
          }
        },
      });
      try {
        const starting = runtime.start();
        await publishing;
        const childPid = await pid;
        const stopping = action === 'stop' ? runtime.stop() : null;
        if (action === 'exit') process.kill(childPid, 'SIGTERM');
        await teardownStarted;
        releasePublish();
        if (action === 'exit') {
          await expect(starting).rejects.toThrow(
            'claude resident child exited',
          );
        } else {
          await stopping;
          await expect(starting).rejects.toThrow(
            'claude-code runtime is stopped',
          );
        }
        // Start never completed, so no native turn.ended may preempt Core's
        // projectFailedEnd carrying the real startup error.
        expect(nativeEnds).toEqual([]);
      } finally {
        releasePublish();
        await runtime.stop();
      }
    },
  );
});

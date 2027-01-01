import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  AgentRuntime,
  AgentRuntimeCreateContext,
  AgentRuntimeEvent,
  AgentRuntimeStateUpdate,
  DreamuxLogger,
  RuntimeCompletion,
} from '@excitedjs/dreamux-types';

import { PiLiveActivity } from '../src/activity-live.js';
import { defaultPiConfig, type PiConfig } from '../src/config.js';
import providerFactory from '../src/index.js';
import { encodePiCwd } from '../src/paths.js';
import { createPiAgentRuntimeProvider } from '../src/provider.js';

const here = dirname(fileURLToPath(import.meta.url));
const fakePiScript = join(here, 'helpers', 'fake-pi-rpc.mjs');

const activeRuntimes: AgentRuntime[] = [];
const tempDirs: string[] = [];

const silentLogger: DreamuxLogger = {
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

async function createFakeBin(dir: string): Promise<string> {
  if (process.platform === 'win32') {
    const cmdPath = join(dir, 'fake-pi.cmd');
    await writeFile(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${fakePiScript}" %*\r\n`,
      'utf8',
    );
    return cmdPath;
  }
  const shPath = join(dir, 'fake-pi');
  await writeFile(
    shPath,
    `#!/usr/bin/env sh\nexec "${process.execPath}" "${fakePiScript}" "$@"\n`,
    'utf8',
  );
  await chmod(shPath, 0o755);
  return shPath;
}

interface Harness {
  readonly root: string;
  readonly cwd: string;
  readonly agentDir: string;
  readonly logsDir: string;
  readonly bin: string;
  readonly states: AgentRuntimeStateUpdate[];
  readonly events: AgentRuntimeEvent[];
  createRuntime(
    overrides?: Partial<AgentRuntimeCreateContext<PiConfig>>,
    configOverrides?: Partial<PiConfig>,
  ): Promise<AgentRuntime>;
}

async function createHarness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'dreamux-pi-rt-'));
  tempDirs.push(root);
  const cwd = join(root, 'workspace');
  const agentDir = join(root, 'pi-agent');
  const logsDir = join(root, 'logs');
  const cacheDir = join(root, 'cache');
  await mkdir(cwd, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await mkdir(logsDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });
  const bin = await createFakeBin(root);
  const states: AgentRuntimeStateUpdate[] = [];
  const events: AgentRuntimeEvent[] = [];
  const provider = createPiAgentRuntimeProvider();

  return {
    root,
    cwd,
    agentDir,
    logsDir,
    bin,
    states,
    events,
    async createRuntime(overrides = {}, configOverrides = {}) {
      const config: PiConfig = {
        ...defaultPiConfig(),
        bin,
        ...configOverrides,
        extra_env: {
          PI_CODING_AGENT_DIR: agentDir,
          ...(configOverrides.extra_env ?? {}),
        },
      };
      const context: AgentRuntimeCreateContext<PiConfig> = {
        identity: { runtimeId: 'pi-test-1', sessionId: null },
        config,
        cwd,
        mcpServers: [],
        skillSources: [],
        disabledFeatures: ['userInterrupt', 'cron'],
        paths: {
          cacheDir: () => cacheDir,
          logsDir: () => logsDir,
          runtimeSocketDirs: () => [],
        },
        state: {
          publish: async (update) => {
            states.push(update);
          },
        },
        events: (event) => {
          events.push(event);
        },
        logger: silentLogger,
        ...overrides,
      };
      const runtime = await provider.createRuntime(context);
      activeRuntimes.push(runtime);
      return runtime;
    },
  };
}

afterEach(async () => {
  while (activeRuntimes.length > 0) {
    const rt = activeRuntimes.pop()!;
    await rt.stop().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('PiRuntime contract', () => {
  it('supports outputSchema via bundled dreamux_structured_output tool and fails loudly when omitted by model', async () => {
    const h = await createHarness();
    const runtime = await h.createRuntime({
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, count: { type: 'integer' } },
        required: ['ok', 'count'],
      },
    });
    await runtime.start();

    // Valid terminating tool call (after an initial validation-error retry) settles with exact JSON.
    const okAdm = await runtime.submit({ text: 'STRUCTURED_OK' });
    expect(okAdm.status).toBe('submitted');
    if (okAdm.status !== 'submitted') return;
    const okSettlement = await okAdm.submission.settled;
    expect(okSettlement).toEqual({
      kind: 'completion',
      completion: {
        status: 'completed',
        resultText: '{"ok":true,"count":3,"env":true,"ext":true}',
      },
    });

    // Plain-text turn without invoking dreamux_structured_output fails loudly.
    const missAdm = await runtime.submit({ text: 'STRUCTURED_MISSING' });
    expect(missAdm.status).toBe('submitted');
    if (missAdm.status !== 'submitted') return;
    const missSettlement = await missAdm.submission.settled;
    expect(missSettlement.kind).toBe('completion');
    if (missSettlement.kind === 'completion') {
      expect(missSettlement.completion.status).toBe('failed');
      if (missSettlement.completion.status === 'failed') {
        expect(missSettlement.completion.error.message).toMatch(
          /dreamux_structured_output/,
        );
      }
    }
  });

  it('starts fresh, publishes sessionId and ready, and handles single-chunk fast completion without microtask races', async () => {
    const h = await createHarness();
    const runtime = await h.createRuntime();
    const startOutcome = await runtime.start();
    expect(startOutcome).toEqual({ continuity: 'fresh' });
    expect(h.states).toEqual([
      { kind: 'status', status: 'starting' },
      { kind: 'session', sessionId: 'fake-pi-session-001' },
      { kind: 'status', status: 'ready' },
    ]);

    const admission = await runtime.submit({ text: 'FAST_SINGLE_CHUNK' });
    expect(admission.status).toBe('submitted');
    if (admission.status !== 'submitted') return;
    const settlement = await admission.submission.settled;
    expect(settlement.kind).toBe('completion');
    if (settlement.kind !== 'completion') return;
    expect(settlement.completion).toEqual({
      status: 'completed',
      resultText: 'fast-reply',
    });

    const resultEvents = h.events.filter(
      (e): e is Extract<AgentRuntimeEvent, { kind: 'turn.result' }> =>
        e.kind === 'turn.result',
    );
    expect(resultEvents).toHaveLength(1);
    expect(resultEvents[0]?.completion).toBe(settlement.completion);
  });

  it('rejects ephemeral --no-session startup (null sessionFile) loudly (B7a)', async () => {
    const h = await createHarness();
    const runtime = await h.createRuntime({}, { extra_args: ['--no-session'] });
    await expect(runtime.start()).rejects.toThrow(/persistent sessions/);
    expect(h.states.some((s) => s.kind === 'session')).toBe(false);
  });

  it('fails startup fast when a startup extension emits a blocking dialog before RPC stdin is ready (B10)', async () => {
    const h = await createHarness();
    const runtime = await h.createRuntime(
      {},
      { extra_env: { FAKE_PI_STARTUP_DIALOG: '1' } },
    );
    await expect(runtime.start()).rejects.toThrow(
      /interactive extension dialog/,
    );
    expect(
      h.states.some((s) => s.kind === 'status' && s.status === 'ready'),
    ).toBe(false);
  });

  it('never publishes ready if the child exits during durable session publish (B4)', async () => {
    const h = await createHarness();
    const runtime = await h.createRuntime(
      {
        state: {
          publish: async (update) => {
            h.states.push(update);
            if (update.kind === 'session') {
              // Give the child (including Windows cmd.exe wrapper) time to exit
              // right after stats while session publish is still pending.
              await new Promise((r) => setTimeout(r, 500));
            }
          },
        },
      },
      { extra_env: { FAKE_PI_EXIT_AFTER_STATS: '1' } },
    );
    await expect(runtime.start()).rejects.toThrow();
    expect(
      h.states.some((s) => s.kind === 'status' && s.status === 'ready'),
    ).toBe(false);
  });

  it('survives stderr log open errors without crashing the host (B3)', async () => {
    const h = await createHarness();
    // Create a directory where the stderr log file would be opened so createWriteStream emits EISDIR.
    const conflictPath = join(h.logsDir, 'pi', 'pi-stderr-dir.stderr.log');
    await mkdir(conflictPath, { recursive: true });
    const runtime = await h.createRuntime({
      identity: { runtimeId: 'pi-stderr-dir', sessionId: null },
    });
    const outcome = await runtime.start();
    expect(outcome).toEqual({ continuity: 'fresh' });
  });

  it('resumes an existing exact session file and fails loud on missing or mismatched sessions', async () => {
    const h = await createHarness();
    const missingRuntime = await h.createRuntime({
      identity: { runtimeId: 'pi-miss', sessionId: 'does-not-exist' },
    });
    await expect(missingRuntime.start()).rejects.toThrow(/not found/);
    expect(h.states.some((s) => s.kind === 'session')).toBe(false);

    const sessionDir = join(
      h.agentDir,
      'sessions',
      encodePiCwd(await realpath(h.cwd)),
    );
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      join(sessionDir, '2026-12-01T00-00-00-000Z_resume-ok.jsonl'),
      `${JSON.stringify({
        type: 'session',
        version: 3,
        id: 'resume-ok',
        timestamp: '2026-12-01T00:00:00.000Z',
        cwd: h.cwd,
      })}\n`,
      'utf8',
    );

    const mismatchRuntime = await h.createRuntime(
      { identity: { runtimeId: 'pi-mismatch', sessionId: 'resume-ok' } },
      { extra_env: { FAKE_PI_SESSION_ID: 'wrong-id' } },
    );
    await expect(mismatchRuntime.start()).rejects.toThrow(/mismatch/);

    const okRuntime = await h.createRuntime({
      identity: { runtimeId: 'pi-ok', sessionId: 'resume-ok' },
    });
    const outcome = await okRuntime.start();
    expect(outcome).toEqual({ continuity: 'resumed' });
  });

  it('emits rich live RuntimeActivity, cumulative token.usage (including toolResult.usage), compaction, title change, and injects MCP via env', async () => {
    const h = await createHarness();
    const runtime = await h.createRuntime(
      {
        mcpServers: [
          {
            name: 'teammate',
            command: 'node',
            args: ['shim.js'],
            env: { DREAMUX_MCP_TOKEN: 'tok' },
          },
        ],
      },
      {
        extra_env: {
          FAKE_PI_SEED_INPUT: '500',
          FAKE_PI_SEED_OUTPUT: '100',
          FAKE_PI_CONTEXT_WINDOW: '128000',
        },
      },
    );
    await runtime.start();
    const admission = await runtime.submit({ text: 'RICH_TURN' });
    expect(admission.status).toBe('submitted');
    if (admission.status !== 'submitted') return;
    const settlement = await admission.submission.settled;
    expect(settlement).toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'done:mcp:env' },
    });

    const kinds = h.events.map((e) => e.kind);
    expect(kinds).toContain('session.title.changed');
    expect(kinds).toContain('assistant.reasoning');
    expect(kinds).toContain('tool.call');
    expect(kinds).toContain('context.compacted');
    expect(kinds).toContain('assistant.message');
    expect(kinds).toContain('turn.result');
    expect(kinds).toContain('token.usage');
    expect(kinds).toContain('turn.ended');

    const titleEvent = h.events.find((e) => e.kind === 'session.title.changed');
    expect(titleEvent).toEqual({
      kind: 'session.title.changed',
      title: 'Pi Refactor Topic',
    });

    const toolEvents = h.events.filter(
      (e): e is Extract<AgentRuntimeEvent, { kind: 'tool.call' }> =>
        e.kind === 'tool.call',
    );
    expect(toolEvents.map((t) => [t.id, t.action, t.status])).toEqual([
      ['call_bash_1', 'run', 'started'],
      ['call_bash_1', 'run', 'completed'],
      ['call_mcp_1', null, 'started'],
      ['call_mcp_1', null, 'failed'],
    ]);
    expect(toolEvents[0]?.invocation).toBe('echo hello');
    expect(toolEvents[3]?.error).toBe('boom');

    const usageEvent = h.events.find(
      (e): e is Extract<AgentRuntimeEvent, { kind: 'token.usage' }> =>
        e.kind === 'token.usage',
    );
    // Seed (500 in, 100 out) + toolResult (15 in, 5 out) + compaction (30 in, 10 out) + message (100+50+10 in, 25 out)
    expect(usageEvent?.inputTokens).toBe(705);
    expect(usageEvent?.outputTokens).toBe(140);
    expect(usageEvent?.context).toEqual({
      usedTokens: 185,
      windowTokens: 128000,
    });
    expect(usageEvent?.cache).toEqual({
      cachedTokens: 50,
      cacheBaseTokens: 705,
    });
  });

  it('serializes concurrent idle submit() admissions so two simultaneous prompts never collide (B1)', async () => {
    const h = await createHarness();
    const runtime = await h.createRuntime();
    await runtime.start();

    // Submit A and B concurrently without awaiting A's ACK first.
    const [a, b] = await Promise.all([
      runtime.submit({ text: 'ASYNC_IDLE:A', trigger: 'user' }),
      runtime.submit({ text: 'ASYNC_IDLE:B', trigger: 'completion' }),
    ]);
    expect(a.status).toBe('submitted');
    expect(b.status).toBe('submitted');
    if (a.status !== 'submitted' || b.status !== 'submitted') return;

    const [sa, sb] = await Promise.all([
      a.submission.settled,
      b.submission.settled,
    ]);
    expect(sa.kind).toBe('completion');
    expect(sb.kind).toBe('completion');
    if (sa.kind !== 'completion' || sb.kind !== 'completion') return;
    expect(sa.completion).toBe(sb.completion);
    expect(sa.completion).toEqual({
      status: 'completed',
      resultText: 'steer:ASYNC_IDLE:A|followUp:ASYNC_IDLE:B',
    });
  });

  it('clears queued follow-up messages on interrupt so settled-stopped inputs never execute later (B2)', async () => {
    const h = await createHarness();
    const runtime = await h.createRuntime();
    expect(await runtime.interrupt()).toEqual({ status: 'idle' });
    await runtime.start();
    expect(await runtime.interrupt()).toEqual({ status: 'idle' });

    const a = await runtime.submit({ text: 'SLOW:5000', trigger: 'user' });
    const b = await runtime.submit({
      text: 'queued-news-B',
      trigger: 'completion',
    });
    expect(a.status).toBe('submitted');
    expect(b.status).toBe('submitted');
    if (a.status !== 'submitted' || b.status !== 'submitted') return;

    const interruptOutcome = await runtime.interrupt();
    expect(interruptOutcome).toEqual({ status: 'interrupted' });
    expect(await a.submission.settled).toEqual({ kind: 'stopped' });
    expect(await b.submission.settled).toEqual({ kind: 'stopped' });

    expect(h.events.some((e) => e.kind === 'turn.interrupted')).toBe(true);
    expect(
      h.events.some(
        (e) => e.kind === 'turn.ended' && e.status === 'interrupted',
      ),
    ).toBe(true);
    expect(h.events.some((e) => e.kind === 'turn.result')).toBe(false);

    // Subsequent submit C must execute ONLY C — queued B must NOT leak into C.
    const c = await runtime.submit({ text: 'after-interrupt-C' });
    expect(c.status).toBe('submitted');
    if (c.status !== 'submitted') return;
    expect(await c.submission.settled).toEqual({
      kind: 'completion',
      completion: {
        status: 'completed',
        resultText: 'echo:steer:after-interrupt-C',
      },
    });
  });

  it('overwrites pre-tool transition text with null when final assistant turn has no text (N1)', async () => {
    const h = await createHarness();
    const runtime = await h.createRuntime();
    await runtime.start();

    const adm = await runtime.submit({ text: 'TOOL_THEN_THINKING_ONLY' });
    expect(adm.status).toBe('submitted');
    if (adm.status !== 'submitted') return;
    expect(await adm.submission.settled).toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: null },
    });
  });

  it('classifies preflight rejection as failed, extension handled as appended, crash as ambiguous, and cancels unattended dialogs', async () => {
    const h = await createHarness();
    const runtime = await h.createRuntime();
    await runtime.start();

    const failed = await runtime.submit({ text: 'FAIL_PREFLIGHT' });
    expect(failed.status).toBe('failed');

    const handled = await runtime.submit({ text: 'HANDLED_BY_EXTENSION' });
    expect(handled).toEqual({ status: 'appended' });

    const dialogAdm = await runtime.submit({ text: 'DIALOG_TEST' });
    expect(dialogAdm.status).toBe('submitted');
    if (dialogAdm.status === 'submitted') {
      const settled = await dialogAdm.submission.settled;
      expect(settled).toEqual({
        kind: 'completion',
        completion: { status: 'completed', resultText: 'dialog:cancelled' },
      });
    }

    const unicodeAdm = await runtime.submit({ text: 'UNICODE_LINE_SEP' });
    expect(unicodeAdm.status).toBe('submitted');
    if (unicodeAdm.status === 'submitted') {
      const settled = await unicodeAdm.submission.settled;
      expect(settled).toEqual({
        kind: 'completion',
        completion: { status: 'completed', resultText: 'a\u2028b\u2029c' },
      });
    }

    const errAdm = await runtime.submit({ text: 'NATIVE_ERROR' });
    expect(errAdm.status).toBe('submitted');
    if (errAdm.status === 'submitted') {
      const settled = await errAdm.submission.settled;
      expect(settled.kind).toBe('completion');
      if (settled.kind === 'completion') {
        expect(settled.completion.status).toBe('failed');
        if (settled.completion.status === 'failed') {
          expect(settled.completion.error.message).toBe('Upstream 500 error');
        }
      }
    }

    const ambiguous = await runtime.submit({ text: 'CRASH_BEFORE_RESPONSE' });
    expect(ambiguous.status).toBe('ambiguous');
    await vi.waitFor(() =>
      expect(h.events).toContainEqual(
        expect.objectContaining({
          kind: 'turn.ended',
          status: 'failed',
          reason: expect.stringContaining('exited unexpectedly'),
        }),
      ),
    );
  });

  it('observes unprompted native background turns and emits turn.result once', async () => {
    const h = await createHarness();
    const runtime = await h.createRuntime();
    await runtime.start();

    const adm = await runtime.submit({ text: 'TRIGGER_BACKGROUND' });
    expect(adm.status).toBe('submitted');
    if (adm.status === 'submitted') {
      await adm.submission.settled;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    const results = h.events
      .filter(
        (e): e is Extract<AgentRuntimeEvent, { kind: 'turn.result' }> =>
          e.kind === 'turn.result',
      )
      .map((e) => e.completion);
    expect(results).toEqual<RuntimeCompletion[]>([
      { status: 'completed', resultText: 'foreground-done' },
      { status: 'completed', resultText: 'background-news' },
    ]);
  });

  it('fences new submissions synchronously on stop() and converges cleanly', async () => {
    const h = await createHarness();
    const runtime = await h.createRuntime();
    await runtime.start();

    const active = await runtime.submit({ text: 'SLOW:5000' });
    expect(active.status).toBe('submitted');

    const stopPromise = runtime.stop();
    const afterFence = await runtime.submit({ text: 'too-late' });
    expect(afterFence).toEqual({ status: 'stopped' });

    await stopPromise;
    if (active.status === 'submitted') {
      expect(await active.submission.settled).toEqual({ kind: 'stopped' });
    }
    expect(h.states.at(-1)).toEqual({ kind: 'status', status: 'stopped' });
  });

  it('fences and tears down when state sink lease is revoked during start', async () => {
    const h = await createHarness();
    const runtime = await h.createRuntime({
      state: {
        publish: async (update) => {
          h.states.push(update);
          if (update.kind === 'session') {
            const err = new Error('lease revoked');
            err.name = 'AgentRuntimeStateLeaseRevokedError';
            throw err;
          }
        },
      },
    });
    await expect(runtime.start()).rejects.toThrow('lease revoked');
    expect(await runtime.submit({ text: 'blocked' })).toEqual({
      status: 'stopped',
    });
    await runtime.stop();
    expect(h.events.filter((e) => e.kind === 'turn.ended')).toEqual([]);
  });

  it('handles stop() racing a still-pending start() cleanly', async () => {
    const h = await createHarness();
    const runtime = await h.createRuntime();
    const starting = runtime.start();
    const stopping = runtime.stop();
    await expect(starting).rejects.toThrow();
    await stopping;
  });

  it('exposes default provider factory, operatorStateRoot, and onboard binary prompt', async () => {
    const provider = await providerFactory({
      ref: 'npm:@excitedjs/agent-runtime-pi',
    });
    expect(provider.operatorStateRoot?.({ HOME: '/home/bob' })).toBe(
      join('/home/bob', '.pi', 'agent'),
    );
    const collected = await provider.onboard?.collect(
      {
        providerRef: 'npm:@excitedjs/agent-runtime-pi',
        providerId: 'pi',
        env: {},
        interactive: true,
      },
      {
        text: async () => '/usr/local/bin/pi',
        secret: async () => '',
        confirm: async () => true,
      },
    );
    expect(collected).toEqual({ bin: '/usr/local/bin/pi' });
  });
});

describe('PiLiveActivity optimistic cache and speed telemetry', () => {
  it('accumulates native cache counters and pairs assistant durationMs for speed across turns while ignoring toolResult durationMs and untimed seeds', () => {
    const events: AgentRuntimeEvent[] = [];
    const activity = new PiLiveActivity((event) => {
      events.push(event);
    });
    activity.seedFromSessionStats({
      tokens: {
        input: 400,
        output: 500,
        cacheRead: 1_500,
        cacheWrite: 100,
      },
      contextUsage: { tokens: 2_000, contextWindow: 200_000 },
    });

    activity.onRunStart();
    // Tool execution durationMs must NOT count toward LLM generation speed.
    activity.onEvent({
      type: 'message_end',
      message: {
        role: 'toolResult',
        durationMs: 9_000,
        usage: {
          input: 100,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 120,
        },
      },
    });
    // Assistant message with native monotonic durationMs: paired into speed.
    activity.onEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'first' }],
        durationMs: 2_000,
        usage: {
          input: 100,
          output: 80,
          cacheRead: 800,
          cacheWrite: 0,
          totalTokens: 980,
        },
      },
    });
    activity.emitRunSettled('completed', null, false);

    const firstUsage = events.find((e) => e.kind === 'token.usage');
    expect(firstUsage).toEqual({
      kind: 'token.usage',
      occurredAt: expect.any(Number),
      id: expect.stringMatching(/^pi-[0-9a-f]{8}-turn-1$/),
      inputTokens: 3_000,
      outputTokens: 600,
      context: { usedTokens: 980, windowTokens: 200_000 },
      cache: { cachedTokens: 2_300, cacheBaseTokens: 3_000 },
      speed: { outputTokens: 80, generationMs: 2_000 },
    });

    // Second turn: untimed assistant message advances totals and cache, while
    // speed preserves the previous timed pair without adding untimed output.
    activity.onRunStart();
    activity.onEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'second' }],
        durationMs: 0,
        usage: {
          input: 200,
          output: 120,
          cacheRead: 800,
          cacheWrite: 0,
          totalTokens: 1_120,
        },
      },
    });
    activity.emitRunSettled('completed', null, false);

    const usageEvents = events.filter((e) => e.kind === 'token.usage');
    expect(usageEvents[1]).toEqual({
      kind: 'token.usage',
      occurredAt: expect.any(Number),
      id: expect.stringMatching(/^pi-[0-9a-f]{8}-turn-2$/),
      inputTokens: 4_000,
      outputTokens: 720,
      context: { usedTokens: 1_120, windowTokens: 200_000 },
      cache: { cachedTokens: 3_100, cacheBaseTokens: 4_000 },
      speed: { outputTokens: 80, generationMs: 2_000 },
    });
  });

  it('omits cache when no cache activity occurred and omits speed when durationMs is absent', () => {
    const events: AgentRuntimeEvent[] = [];
    const activity = new PiLiveActivity((event) => {
      events.push(event);
    });
    activity.onRunStart();
    activity.onEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'plain' }],
        usage: {
          input: 500,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 550,
        },
      },
    });
    activity.emitRunSettled('completed', null, false);

    const usage = events.find((e) => e.kind === 'token.usage');
    expect(usage).toEqual({
      kind: 'token.usage',
      occurredAt: expect.any(Number),
      id: expect.stringMatching(/^pi-[0-9a-f]{8}-turn-1$/),
      inputTokens: 500,
      outputTokens: 50,
      context: { usedTokens: 550, windowTokens: null },
    });
    expect(usage !== undefined && 'cache' in usage).toBe(false);
    expect(usage !== undefined && 'speed' in usage).toBe(false);
  });

  it('accumulates standalone entry_appended usage (e.g. cache warming) identically to seeded stats without affecting speed or context', () => {
    const liveEvents: AgentRuntimeEvent[] = [];
    const live = new PiLiveActivity((event) => {
      liveEvents.push(event);
    });
    live.setContextWindow(200_000);
    // Idle cache-warmer entry_appended before a turn starts: updates cumulative
    // totals and cache telemetry without marking an active run's usage or speed.
    live.onEvent({
      type: 'entry_appended',
      entry: {
        type: 'usage',
        usage: {
          input: 0,
          output: 0,
          cacheRead: 50_000,
          cacheWrite: 0,
          totalTokens: 50_000,
        },
      },
    });
    live.onRunStart();
    live.onEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'warm' }],
        durationMs: 1_000,
        usage: {
          input: 50_500,
          output: 50,
          cacheRead: 500,
          cacheWrite: 0,
          totalTokens: 51_050,
        },
      },
    });
    live.emitRunSettled('completed', null, false);

    // Compare against a fresh resumed instance seeded with equivalent session stats.
    const resumedEvents: AgentRuntimeEvent[] = [];
    const resumed = new PiLiveActivity((event) => {
      resumedEvents.push(event);
    });
    resumed.seedFromSessionStats({
      tokens: {
        input: 0,
        output: 0,
        cacheRead: 50_000,
        cacheWrite: 0,
      },
      contextUsage: { tokens: null, contextWindow: 200_000 },
    });
    resumed.onRunStart();
    resumed.onEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'warm' }],
        durationMs: 1_000,
        usage: {
          input: 50_500,
          output: 50,
          cacheRead: 500,
          cacheWrite: 0,
          totalTokens: 51_050,
        },
      },
    });
    resumed.emitRunSettled('completed', null, false);

    const liveUsage = liveEvents.find((e) => e.kind === 'token.usage');
    const resumedUsage = resumedEvents.find((e) => e.kind === 'token.usage');
    expect(liveUsage).toEqual({
      kind: 'token.usage',
      occurredAt: expect.any(Number),
      id: expect.stringMatching(/^pi-[0-9a-f]{8}-turn-1$/),
      inputTokens: 101_000,
      outputTokens: 50,
      context: { usedTokens: 51_050, windowTokens: 200_000 },
      cache: { cachedTokens: 50_500, cacheBaseTokens: 101_000 },
      speed: { outputTokens: 50, generationMs: 1_000 },
    });
    expect(resumedUsage).toEqual({
      ...liveUsage,
      id: expect.stringMatching(/^pi-[0-9a-f]{8}-turn-1$/),
      occurredAt: expect.any(Number),
    });
    if (
      liveUsage?.kind === 'token.usage' &&
      resumedUsage?.kind === 'token.usage'
    ) {
      expect(resumedUsage.id).not.toBe(liveUsage.id);
    }
  });

  it('accumulates extension compaction entry_appended usage identically to seeded stats while clearing stale context and excluding speed', () => {
    const liveEvents: AgentRuntimeEvent[] = [];
    const live = new PiLiveActivity((event) => {
      liveEvents.push(event);
    });
    live.setContextWindow(200_000);
    live.onRunStart();
    live.onEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'turn-1' }],
        durationMs: 2_000,
        usage: {
          input: 16_000,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 16_050,
        },
      },
    });
    // Extension-submitted compaction emits entry_appended without compaction_end.
    live.onEvent({
      type: 'entry_appended',
      entry: {
        type: 'compaction',
        usage: {
          input: 1_000,
          output: 100,
          cacheRead: 18_000,
          cacheWrite: 0,
          totalTokens: 19_100,
        },
      },
    });
    live.emitRunSettled('completed', null, false);

    // Second turn after compaction.
    live.onRunStart();
    live.onEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'turn-2' }],
        durationMs: 2_000,
        usage: {
          input: 5_000,
          output: 50,
          cacheRead: 5_000,
          cacheWrite: 0,
          totalTokens: 10_050,
        },
      },
    });
    live.emitRunSettled('completed', null, false);

    // Compare against a resumed session seeded with turn-1 + compaction stats.
    const resumedEvents: AgentRuntimeEvent[] = [];
    const resumed = new PiLiveActivity((event) => {
      resumedEvents.push(event);
    });
    resumed.seedFromSessionStats({
      tokens: {
        input: 17_000,
        output: 150,
        cacheRead: 18_000,
        cacheWrite: 0,
      },
      contextUsage: { tokens: null, contextWindow: 200_000 },
    });
    resumed.onRunStart();
    resumed.onEvent({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'turn-2' }],
        durationMs: 2_000,
        usage: {
          input: 5_000,
          output: 50,
          cacheRead: 5_000,
          cacheWrite: 0,
          totalTokens: 10_050,
        },
      },
    });
    resumed.emitRunSettled('completed', null, false);

    const liveUsages = liveEvents.filter((e) => e.kind === 'token.usage');
    const resumedUsage = resumedEvents.find((e) => e.kind === 'token.usage');
    expect(liveEvents.some((e) => e.kind === 'context.compacted')).toBe(true);
    // Turn 1 context was cleared by the compaction entry; compaction usage is included.
    expect(liveUsages[0]).toEqual({
      kind: 'token.usage',
      occurredAt: expect.any(Number),
      id: expect.stringMatching(/^pi-[0-9a-f]{8}-turn-1$/),
      inputTokens: 35_000,
      outputTokens: 150,
      context: null,
      cache: { cachedTokens: 18_000, cacheBaseTokens: 35_000 },
      speed: { outputTokens: 50, generationMs: 2_000 },
    });
    // Turn 2 cumulative totals and cache match resumed stats 1:1 (45,000 in, 200 out, 23,000 cached).
    expect(liveUsages[1]).toEqual({
      kind: 'token.usage',
      occurredAt: expect.any(Number),
      id: expect.stringMatching(/^pi-[0-9a-f]{8}-turn-2$/),
      inputTokens: 45_000,
      outputTokens: 200,
      context: { usedTokens: 10_050, windowTokens: 200_000 },
      cache: { cachedTokens: 23_000, cacheBaseTokens: 45_000 },
      speed: { outputTokens: 100, generationMs: 4_000 },
    });
    expect(resumedUsage).toMatchObject({
      inputTokens: 45_000,
      outputTokens: 200,
      context: { usedTokens: 10_050, windowTokens: 200_000 },
      cache: { cachedTokens: 23_000, cacheBaseTokens: 45_000 },
      speed: { outputTokens: 50, generationMs: 2_000 },
    });
  });

  it('allocates strictly disjoint synthetic display IDs across separate PiLiveActivity instances', () => {
    const runInstance = () => {
      const events: AgentRuntimeEvent[] = [];
      const activity = new PiLiveActivity((event) => {
        events.push(event);
      });
      activity.onRunStart();
      activity.onEvent({
        type: 'message_start',
        message: { role: 'assistant' },
      });
      activity.onEvent({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'thinking_delta',
          contentIndex: 0,
          delta: 'plan',
        },
      });
      activity.onEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'done' }],
          usage: { input: 100, output: 20, totalTokens: 120 },
        },
      });
      activity.onEvent({
        type: 'compaction_end',
        aborted: false,
        result: { usage: { input: 10, output: 5, totalTokens: 15 } },
      });
      activity.emitRunSettled('interrupted', null, true);
      return events;
    };

    const first = runInstance();
    const second = runInstance();
    const idOf = (
      events: readonly AgentRuntimeEvent[],
      kind:
        | 'assistant.message'
        | 'assistant.reasoning'
        | 'token.usage'
        | 'context.compacted'
        | 'turn.interrupted',
    ): string => {
      const found = events.find((e) => e.kind === kind);
      if (found === undefined || !('id' in found)) {
        throw new Error(`missing ${kind}`);
      }
      return found.id;
    };

    expect(idOf(first, 'assistant.message')).toMatch(/^pi-[0-9a-f]{8}-msg-1$/);
    expect(idOf(first, 'assistant.reasoning')).toBe(
      idOf(first, 'assistant.message'),
    );
    expect(idOf(first, 'token.usage')).toMatch(/^pi-[0-9a-f]{8}-turn-1$/);
    expect(idOf(first, 'turn.interrupted')).toBe(idOf(first, 'token.usage'));
    expect(idOf(first, 'context.compacted')).toMatch(
      /^pi-[0-9a-f]{8}-compact-1$/,
    );

    for (const kind of [
      'assistant.message',
      'assistant.reasoning',
      'token.usage',
      'context.compacted',
      'turn.interrupted',
    ] as const) {
      expect(idOf(first, kind)).not.toBe(idOf(second, kind));
    }
  });
});

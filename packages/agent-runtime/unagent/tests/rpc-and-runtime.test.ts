import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type {
  AgentRuntimeCreateContext,
  AgentRuntimeEvent,
  AgentRuntimeLogger,
  AgentRuntimeMcpServer,
  AgentRuntimeStateUpdate,
} from '@excitedjs/dreamux-types';
import { isUnsupportedFeatureError } from '@excitedjs/dreamux-utils';

import { UnagentLiveActivity } from '../src/activity-live.js';
import { defaultUnagentConfig, type UnagentConfig } from '../src/config.js';
import { deliveryForTrigger } from '../src/protocol.js';
import { UnagentRuntime } from '../src/runtime.js';

const silentLogger: AgentRuntimeLogger = {
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function writeFakeDaemonScript(
  dir: string,
  body: string,
): Promise<string> {
  const scriptPath = join(dir, 'fake-unagent-daemon.mjs');
  await writeFile(scriptPath, `${body}\n`, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = join(dir, 'fake-unagent-daemon.cmd');
    await writeFile(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      'utf8',
    );
    return cmdPath;
  }
  const shPath = join(dir, 'fake-unagent-daemon');
  await writeFile(
    shPath,
    `#!/usr/bin/env sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
    'utf8',
  );
  await chmod(shPath, 0o755);
  return shPath;
}

function makeContext(
  dir: string,
  bin: string,
  overrides: Partial<AgentRuntimeCreateContext<UnagentConfig>> = {},
): {
  context: AgentRuntimeCreateContext<UnagentConfig>;
  states: AgentRuntimeStateUpdate[];
  events: AgentRuntimeEvent[];
} {
  const states: AgentRuntimeStateUpdate[] = [];
  const events: AgentRuntimeEvent[] = [];
  const config: UnagentConfig = {
    ...defaultUnagentConfig(),
    bin,
    ...(overrides.config ?? {}),
  };
  const context: AgentRuntimeCreateContext<UnagentConfig> = {
    identity: { runtimeId: 'rt-test', sessionId: null },
    cwd: dir,
    mcpServers: [],
    skillSources: [],
    disabledFeatures: [],
    paths: {
      cacheDir: () => join(dir, 'cache'),
      logsDir: () => join(dir, 'logs'),
      runtimeSocketDirs: () => [dir],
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
    config,
  };
  return { context, states, events };
}

/**
 * Shared Node fake daemon harness speaking unAgent's exact JSON-RPC 2.0
 * protocol over a Unix socket (`--socket <path>`).
 */
const FAKE_DAEMON_SERVER = `
import { createServer } from 'node:net';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    socket: { type: 'string' },
    'data-dir': { type: 'string' },
    settings: { type: 'string' },
    profile: { type: 'string' },
    version: { type: 'boolean' },
  },
  strict: false,
});

if (values.version) {
  console.log('0.1.5');
  process.exit(0);
}

const mode = process.env.FAKE_MODE || 'normal';
const recorded = { approvals: [], userInputs: [], createParams: null, resumeParams: null, submitParams: [] };
let seq = 1;
let activeSocket = null;
let activeTurnTimer = null;
let currentTurnId = null;
let steerActive = false;
let steerCompletionTimer = null;

function notify(socket, method, params) {
  socket.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\\n');
}

function sendEvent(socket, sessionId, body) {
  seq += 1;
  notify(socket, 'session.event', {
    sessionId,
    event: { seq, at: Date.now(), sessionId, ...body },
  });
}

const server = createServer((socket) => {
  activeSocket = socket;
  socket.setEncoding('utf8');
  let buf = '';
  socket.on('data', (chunk) => {
    buf += chunk;
    let idx = buf.indexOf('\\n');
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      idx = buf.indexOf('\\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      const reply = (result) =>
        socket.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
      const fail = (code, message, kind) =>
        socket.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code, message, data: { kind, retryable: false } } }) + '\\n');

      if (msg.method === 'initialize') {
        if (mode === 'setup_required') {
          reply({ protocolVersion: 1, server: { name: 'unagent-daemon', version: '0.1.5' }, capabilities: ['setup'], setupRequired: true });
        } else if (mode === 'no_session_options') {
          reply({ protocolVersion: 1, server: { name: 'unagent-daemon', version: '0.1.5' }, capabilities: ['session.resume'] });
        } else if (mode === 'no_host_controls') {
          reply({ protocolVersion: 1, server: { name: 'unagent-daemon', version: '0.1.6' }, capabilities: ['session.resume', 'session.options'] });
        } else if (mode === 'steer_fold') {
          reply({ protocolVersion: 1, server: { name: 'unagent-daemon', version: '0.1.7' }, capabilities: ['session.resume', 'session.options', 'session.hostControls', 'turn.steer'] });
        } else {
          reply({ protocolVersion: 1, server: { name: 'unagent-daemon', version: '0.1.5' }, capabilities: mode === 'output_schema' ? ['session.resume', 'session.options', 'session.hostControls', 'turn.outputSchema'] : ['session.resume', 'session.options', 'session.hostControls'] });
        }
      } else if (msg.method === 'session.create') {
        recorded.createParams = msg.params;
        reply({ sessionId: 'sess-1', state: 'idle', lastSeq: seq, events: [], snapshot: null, info: { contextLimit: 128000 } });
      } else if (msg.method === 'session.resume') {
        recorded.resumeParams = msg.params;
        if (mode === 'resume_missing') {
          fail(-32010, 'session not found', 'session_not_found');
        } else {
          reply({ sessionId: msg.params.sessionId, state: 'idle', lastSeq: seq, events: [], snapshot: null, info: { contextLimit: 128000 } });
        }
      } else if (msg.method === 'turn.submit') {
        const sid = msg.params.sessionId;
        const inputId = 'in-' + seq;
        reply({ inputId });
        recorded.submitParams.push(msg.params);
        if (mode === 'crash_mid_turn') {
          sendEvent(socket, sid, { type: 'turn/started', turnId: 'turn-crash', inputIds: [inputId] });
          setTimeout(() => {
            socket.destroy();
            server.close();
            process.exit(1);
          }, 15);
          return;
        }
        if (mode === 'steer_fold') {
          if (msg.params.delivery === 'steer' && steerActive) {
            // unAgent folds the steer into the live turn via turn/steered and
            // settles only once, on the existing turn id.
            sendEvent(socket, sid, { type: 'turn/steered', turnId: currentTurnId, inputIds: [inputId] });
            // Consecutive steers fold into the same turn: arm the completion
            // timer once so a later steer cannot schedule a duplicate
            // turn/completed. Clear the active flag when the turn settles so a
            // subsequent submission starts a fresh turn.
            if (steerCompletionTimer === null) {
              steerCompletionTimer = setTimeout(() => {
                steerCompletionTimer = null;
                steerActive = false;
                sendEvent(socket, sid, {
                  type: 'model/message',
                  turnId: currentTurnId,
                  step: 2,
                  partial: false,
                  message: { text: 'STEERED_ANSWER', toolCalls: [] },
                });
                sendEvent(socket, sid, {
                  type: 'turn/completed',
                  turnId: currentTurnId,
                  outcome: { status: 'completed' },
                });
              }, 20);
            }
          } else {
            steerActive = true;
            currentTurnId = 'turn-steer-1';
            sendEvent(socket, sid, {
              type: 'turn/started',
              turnId: currentTurnId,
              inputIds: [inputId],
            });
          }
          return;
        }
        currentTurnId = 'turn-' + seq;
        sendEvent(socket, sid, { type: 'turn/started', turnId: currentTurnId, inputIds: [inputId] });

        if (mode === 'normal') {
          // Emit private reasoning that MUST NOT be forwarded as progress or final text.
          notify(socket, 'session.reasoning', { sessionId: sid, turnId: currentTurnId, text: 'SECRET_COT_DELTA' });
          sendEvent(socket, sid, {
            type: 'model/message',
            turnId: currentTurnId,
            step: 1,
            partial: false,
            message: { text: '', reasoning: 'SECRET_COT_BLOCK', toolCalls: [{ id: 'c1', name: 'dreamux-team.ping', args: { x: 1 } }] },
          });
          sendEvent(socket, sid, { type: 'tool/requested', turnId: currentTurnId, callId: 'c1', name: 'dreamux-team.ping', args: { x: 1 } });
          // Wait briefly before completing so test can verify tool call did NOT settle turn.
          setTimeout(() => {
            sendEvent(socket, sid, { type: 'tool/result', callId: 'c1', result: { status: 'ok', output: { text: 'pong' } } });
            sendEvent(socket, sid, { type: 'model/usage', turnId: currentTurnId, step: 2, usage: { input: 100, output: 25 } });
            sendEvent(socket, sid, {
              type: 'model/message',
              turnId: currentTurnId,
              step: 2,
              partial: false,
              message: { text: 'FINAL_ANSWER', reasoning: 'SECRET_FINAL_COT', toolCalls: [] },
            });
            sendEvent(socket, sid, { type: 'turn/completed', turnId: currentTurnId, outcome: { status: 'completed' } });
          }, 40);
        } else if (mode === 'streaming') {
          notify(socket, 'session.delta', { sessionId: sid, turnId: currentTurnId, text: 'hel' });
          notify(socket, 'session.delta', { sessionId: sid, turnId: currentTurnId, text: 'lo' });
          setTimeout(() => {
            sendEvent(socket, sid, { type: 'model/message', turnId: currentTurnId, step: 1, partial: false, message: { text: 'hello', toolCalls: [] } });
            sendEvent(socket, sid, { type: 'turn/completed', turnId: currentTurnId, outcome: { status: 'completed' } });
          }, 20);
        } else if (mode === 'capture_attach') {
          setTimeout(() => {
            sendEvent(socket, sid, {
              type: 'model/message',
              turnId: currentTurnId,
              step: 1,
              partial: false,
              message: {
                text: JSON.stringify({
                  createParams: recorded.createParams,
                  resumeParams: recorded.resumeParams,
                }),
                toolCalls: [],
              },
            });
            sendEvent(socket, sid, { type: 'turn/completed', turnId: currentTurnId, outcome: { status: 'completed' } });
          }, 20);
        } else if (mode === 'output_schema') {
          setTimeout(() => {
            const fence = String.fromCharCode(96).repeat(3);
            const fenced = fence + 'json "answer":"42" ' + fence;
            sendEvent(socket, sid, { type: 'model/message', turnId: currentTurnId, step: 1, partial: false, message: { text: fenced, toolCalls: [] } });
            sendEvent(socket, sid, { type: 'turn/completed', turnId: currentTurnId, outcome: { status: 'completed', output: { answer: '42' } } });
          }, 20);
        } else if (mode === 'interrupt') {
          activeTurnTimer = setTimeout(() => {
            sendEvent(socket, sid, { type: 'turn/completed', turnId: currentTurnId, outcome: { status: 'completed' } });
          }, 5000);
        } else if (mode === 'fail_turn') {
          sendEvent(socket, sid, { type: 'turn/completed', turnId: currentTurnId, outcome: { status: 'failed', error: 'model quota exceeded' } });
        } else if (mode === 'approval_and_input') {
          sendEvent(socket, sid, { type: 'approval/requested', requestId: 'req-mcp', callId: 'c-mcp', name: 'dreamux-team.ping', args: {}, risk: 'low', expiresAt: Date.now() + 60000 });
          sendEvent(socket, sid, { type: 'approval/requested', requestId: 'req-shell', callId: 'c-sh', name: 'shell', args: { command: 'rm -rf' }, risk: 'high', expiresAt: Date.now() + 60000 });
          sendEvent(socket, sid, { type: 'user-input/requested', requestId: 'req-ui', callId: 'c-ui', question: 'Confirm?', options: [], allowSupplement: true });
        } else if (mode === 'approval_agent') {
          sendEvent(socket, sid, { type: 'approval/requested', requestId: 'req-start', callId: 'c-start', name: 'start_agent', args: { profile: 'default' }, risk: 'low', expiresAt: Date.now() + 60000 });
          sendEvent(socket, sid, { type: 'approval/requested', requestId: 'req-kill', callId: 'c-kill', name: 'background_task_kill', args: { id: 'bg-1' }, risk: 'high', expiresAt: Date.now() + 60000 });
          sendEvent(socket, sid, { type: 'approval/requested', requestId: 'req-mcp', callId: 'c-mcp', name: 'dreamux-team.ping', args: {}, risk: 'low', expiresAt: Date.now() + 60000 });
        } else if (mode === 'background_peer') {
          // The submitted parent turn settles the Dreamux submission normally.
          setTimeout(() => {
            sendEvent(socket, sid, {
              type: 'model/message',
              turnId: currentTurnId,
              step: 1,
              partial: false,
              message: { text: 'PARENT_ANSWER', toolCalls: [] },
            });
            sendEvent(socket, sid, { type: 'turn/completed', turnId: currentTurnId, outcome: { status: 'completed' } });
          }, 20);
          // The detached child finishes later: unAgent re-injects a peer note
          // that opens a brand-new turn with a kernel-internal input id the
          // Dreamux client never submitted.
          setTimeout(() => {
            const peerTurnId = 'turn-bg-peer-' + seq;
            sendEvent(socket, sid, { type: 'turn/started', turnId: peerTurnId, inputIds: ['peer-note-background-1'] });
            sendEvent(socket, sid, {
              type: 'model/message',
              turnId: peerTurnId,
              step: 1,
              partial: false,
              message: { text: 'BACKGROUND_PEER_RESULT', toolCalls: [] },
            });
            sendEvent(socket, sid, { type: 'turn/completed', turnId: peerTurnId, outcome: { status: 'completed' }, resultText: 'BACKGROUND_PEER_RESULT' });
          }, 70);
        }
      } else if (msg.method === 'approval.respond') {
        recorded.approvals.push(msg.params);
        reply({ accepted: true });
        if (recorded.approvals.length === 2 && recorded.userInputs.length === 1) {
          sendEvent(socket, msg.params.sessionId, {
            type: 'model/message',
            turnId: currentTurnId,
            step: 1,
            partial: false,
            message: { text: JSON.stringify(recorded), toolCalls: [] },
          });
          sendEvent(socket, msg.params.sessionId, { type: 'turn/completed', turnId: currentTurnId, outcome: { status: 'completed' } });
        }
        if (mode === 'approval_agent' && recorded.approvals.length === 3) {
          sendEvent(socket, msg.params.sessionId, {
            type: 'model/message',
            turnId: currentTurnId,
            step: 1,
            partial: false,
            message: { text: JSON.stringify(recorded.approvals), toolCalls: [] },
          });
          sendEvent(socket, msg.params.sessionId, { type: 'turn/completed', turnId: currentTurnId, outcome: { status: 'completed' } });
        }
      } else if (msg.method === 'userInput.respond') {
        recorded.userInputs.push(msg.params);
        reply({ accepted: true });
        if (recorded.approvals.length === 2 && recorded.userInputs.length === 1) {
          sendEvent(socket, msg.params.sessionId, {
            type: 'model/message',
            turnId: currentTurnId,
            step: 1,
            partial: false,
            message: { text: JSON.stringify(recorded), toolCalls: [] },
          });
          sendEvent(socket, msg.params.sessionId, { type: 'turn/completed', turnId: currentTurnId, outcome: { status: 'completed' } });
        }
      } else if (msg.method === 'turn.interrupt') {
        if (activeTurnTimer) clearTimeout(activeTurnTimer);
        reply({ interrupted: true });
        sendEvent(socket, msg.params.sessionId, { type: 'turn/completed', turnId: currentTurnId, outcome: { status: 'interrupted', reason: 'user' } });
      } else if (msg.method === 'daemon.shutdown') {
        if (mode === 'shutdown_drop') {
          socket.destroy();
          setTimeout(() => { server.close(); process.exit(0); }, 10);
          return;
        }
        reply({ accepted: true, activeTurns: 0 });
        setTimeout(() => { server.close(); process.exit(0); }, 10);
      }
    }
  });
});

server.listen(values.socket);
`;

describe('UnagentRuntime RPC lifecycle and boundaries', () => {
  it('completes a tool-using turn without leaking private reasoning or settling early', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dreamux-ua-test-'));
    tempDirs.push(dir);
    const bin = await writeFakeDaemonScript(dir, FAKE_DAEMON_SERVER);
    const { context, states, events } = makeContext(dir, bin, {
      systemPrompt: { append: ['DREAMUX_PROMPT'] },
      mcpServers: [{ name: 'team', command: 'node', args: ['-e', ''] }],
    });

    const runtime = new UnagentRuntime(context);
    const outcome = await runtime.start();
    expect(outcome).toEqual({ continuity: 'fresh' });
    expect(states).toContainEqual({ kind: 'session', sessionId: 'sess-1' });
    expect(states).toContainEqual({ kind: 'status', status: 'ready' });

    const admission = await runtime.submit({ text: 'hello' });
    expect(admission.status).toBe('submitted');
    if (admission.status !== 'submitted') throw new Error('expected submitted');

    let settled = false;
    void admission.submission.settled.then(() => {
      settled = true;
    });
    // Wait a tick: tool/requested arrives immediately, turn must still be pending.
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);

    const settlement = await admission.submission.settled;
    expect(settlement.kind).toBe('completion');
    if (settlement.kind !== 'completion')
      throw new Error('expected completion');
    expect(settlement.completion).toEqual({
      status: 'completed',
      resultText: 'FINAL_ANSWER',
    });

    // Verify private reasoning never leaked into any event and display ids are monotonic.
    expect(JSON.stringify(events)).not.toContain('SECRET_COT');
    expect(events.some((e) => e.kind === 'assistant.reasoning')).toBe(false);
    const assistantMsg = events.find((e) => e.kind === 'assistant.message');
    expect(assistantMsg?.kind).toBe('assistant.message');
    if (assistantMsg?.kind === 'assistant.message') {
      expect(assistantMsg.id).toMatch(/^unagent-[0-9a-f]{8}-msg-\d+$/);
    }

    // Verify shared completion identity on turn.result and tool/usage events.
    const turnResult = events.find((e) => e.kind === 'turn.result');
    expect(turnResult?.kind).toBe('turn.result');
    if (turnResult?.kind === 'turn.result') {
      expect(turnResult.completion).toBe(settlement.completion);
    }
    expect(
      events.filter((e) => e.kind === 'tool.call').map((e) => e.status),
    ).toEqual(['started', 'completed']);
    expect(events.find((e) => e.kind === 'token.usage')).toMatchObject({
      inputTokens: 100,
      outputTokens: 25,
      context: { usedTokens: 100, windowTokens: 128000 },
    });

    await runtime.stop();
  });

  it('interrupts an active turn without manufacturing a turn.result', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dreamux-ua-int-'));
    tempDirs.push(dir);
    const bin = await writeFakeDaemonScript(dir, FAKE_DAEMON_SERVER);
    const { context, events } = makeContext(dir, bin, {
      config: {
        ...defaultUnagentConfig(),
        bin,
        extra_env: { FAKE_MODE: 'interrupt' },
      },
    });

    const runtime = new UnagentRuntime(context);
    await runtime.start();
    const admission = await runtime.submit({ text: 'long task' });
    if (admission.status !== 'submitted') throw new Error('expected submitted');

    const interruptResult = await runtime.interrupt();
    expect(interruptResult).toEqual({ status: 'interrupted' });
    const settlement = await admission.submission.settled;
    expect(settlement).toEqual({ kind: 'stopped' });
    expect(events.some((e) => e.kind === 'turn.result')).toBe(false);
    expect(events.some((e) => e.kind === 'turn.interrupted')).toBe(true);
    expect(events.find((e) => e.kind === 'turn.ended')).toMatchObject({
      status: 'interrupted',
      reason: 'user',
    });

    await runtime.stop();
  });

  it('maps Dreamux triggers to unAgent delivery modes', () => {
    expect(deliveryForTrigger(undefined)).toBe('steer');
    expect(deliveryForTrigger('user')).toBe('steer');
    expect(deliveryForTrigger('scheduled')).toBe('followUp');
    expect(deliveryForTrigger('completion')).toBe('followUp');
    expect(deliveryForTrigger('agent-task')).toBe('followUp');
    expect(deliveryForTrigger('system')).toBe('followUp');
  });

  it('folds a delivery steer into the active turn and settles both on one completion', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dreamux-ua-steer-'));
    tempDirs.push(dir);
    const bin = await writeFakeDaemonScript(dir, FAKE_DAEMON_SERVER);
    const { context, events } = makeContext(dir, bin, {
      config: {
        ...defaultUnagentConfig(),
        bin,
        extra_env: { FAKE_MODE: 'steer_fold' },
      },
    });

    const runtime = new UnagentRuntime(context);
    await runtime.start();

    const first = await runtime.submit({ text: 'long task' });
    if (first.status !== 'submitted') throw new Error('expected submitted');
    // Let turn/started establish the active turn before steering.
    await new Promise((resolve) => setTimeout(resolve, 10));

    const steer = await runtime.submit({ text: 'redirect', trigger: 'user' });
    if (steer.status !== 'submitted') throw new Error('expected submitted');

    const steerSettlement = await steer.submission.settled;
    const firstSettlement = await first.submission.settled;
    expect(steerSettlement).toEqual(firstSettlement);
    expect(steerSettlement.kind).toBe('completion');
    if (
      steerSettlement.kind === 'completion' &&
      steerSettlement.completion.status === 'completed'
    ) {
      expect(steerSettlement.completion.resultText).toBe('STEERED_ANSWER');
    } else {
      throw new Error('expected a completed completion with result text');
    }
    // Two submissions folded into one native turn: exactly one terminal result.
    const turnResults = events.filter(
      (event): event is Extract<AgentRuntimeEvent, { kind: 'turn.result' }> =>
        event.kind === 'turn.result',
    );
    expect(turnResults).toHaveLength(1);
    expect(events.some((e) => e.kind === 'turn.interrupted')).toBe(false);

    // Completion identity: Core's completion-router de-duplicates by object
    // reference, so both submissions settle with the SAME completion object
    // carried by the single turn.result event.
    if (steerSettlement.kind !== 'completion') {
      throw new Error('expected the steer settlement to be a completion');
    }
    if (firstSettlement.kind !== 'completion') {
      throw new Error('expected the first settlement to be a completion');
    }
    expect(steerSettlement.completion).toBe(turnResults[0]!.completion);
    expect(steerSettlement.completion).toBe(firstSettlement.completion);
    expect(firstSettlement.completion).toBe(turnResults[0]!.completion);

    await runtime.stop();
  });

  it('surfaces failed turns accurately', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dreamux-ua-fail-'));
    tempDirs.push(dir);
    const bin = await writeFakeDaemonScript(dir, FAKE_DAEMON_SERVER);
    const { context, events } = makeContext(dir, bin, {
      config: {
        ...defaultUnagentConfig(),
        bin,
        extra_env: { FAKE_MODE: 'fail_turn' },
      },
    });

    const runtime = new UnagentRuntime(context);
    await runtime.start();
    const admission = await runtime.submit({ text: 'boom' });
    if (admission.status !== 'submitted') throw new Error('expected submitted');

    const settlement = await admission.submission.settled;
    expect(settlement.kind).toBe('completion');
    if (settlement.kind !== 'completion')
      throw new Error('expected completion');
    expect(settlement.completion.status).toBe('failed');
    if (settlement.completion.status === 'failed') {
      expect(settlement.completion.error.message).toContain(
        'model quota exceeded',
      );
    }
    expect(events.some((e) => e.kind === 'turn.result')).toBe(true);
    await runtime.stop();
  });

  it('enforces least-privilege approval handling by default and opt-in for injected MCP only', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dreamux-ua-appr-'));
    tempDirs.push(dir);
    const bin = await writeFakeDaemonScript(dir, FAKE_DAEMON_SERVER);

    // Default: deny ALL unattended approvals + cancel user-input.
    const def = makeContext(dir, bin, {
      mcpServers: [{ name: 'team', command: 'node', args: [] }],
      config: {
        ...defaultUnagentConfig(),
        bin,
        auto_approve_injected_mcp: false,
        extra_env: { FAKE_MODE: 'approval_and_input' },
      },
    });
    const rtDefault = new UnagentRuntime(def.context);
    await rtDefault.start();
    const adm1 = await rtDefault.submit({ text: 'check' });
    if (adm1.status !== 'submitted') throw new Error('expected submitted');
    const set1 = await adm1.submission.settled;
    if (set1.kind !== 'completion' || set1.completion.status !== 'completed') {
      throw new Error('expected completed');
    }
    const rec1 = JSON.parse(set1.completion.resultText!) as {
      approvals: { requestId: string; decision: string; scope: string }[];
      userInputs: {
        requestId: string;
        decision: { outcome: string; reason: string };
      }[];
      submitParams: { sessionId: string; text: string; delivery?: string }[];
    };
    // The approval fixture advertises no turn.steer capability, so the wire
    // submit params carry no delivery field (older-daemon fallback).
    expect(rec1.submitParams).toEqual([{ sessionId: 'sess-1', text: 'check' }]);
    expect(rec1.approvals).toEqual([
      expect.objectContaining({
        requestId: 'req-mcp',
        decision: 'deny',
        scope: 'once',
      }),
      expect.objectContaining({
        requestId: 'req-shell',
        decision: 'deny',
        scope: 'once',
      }),
    ]);
    expect(rec1.userInputs).toEqual([
      expect.objectContaining({
        requestId: 'req-ui',
        decision: { outcome: 'cancelled', reason: 'unavailable' },
      }),
    ]);
    await rtDefault.stop();

    // Opt-in: allow ONLY Dreamux-injected MCP tools (`dreamux-team.*`), still deny `shell`.
    const optIn = makeContext(dir, bin, {
      mcpServers: [{ name: 'team', command: 'node', args: [] }],
      config: {
        ...defaultUnagentConfig(),
        bin,
        auto_approve_injected_mcp: true,
        extra_env: { FAKE_MODE: 'approval_and_input' },
      },
    });
    const rtOptIn = new UnagentRuntime(optIn.context);
    await rtOptIn.start();
    const adm2 = await rtOptIn.submit({ text: 'check' });
    if (adm2.status !== 'submitted') throw new Error('expected submitted');
    const set2 = await adm2.submission.settled;
    if (set2.kind !== 'completion' || set2.completion.status !== 'completed') {
      throw new Error('expected completed');
    }
    const rec2 = JSON.parse(set2.completion.resultText!) as {
      approvals: { requestId: string; decision: string; scope: string }[];
    };
    expect(rec2.approvals).toEqual([
      expect.objectContaining({
        requestId: 'req-mcp',
        decision: 'allow',
        scope: 'once',
      }),
      expect.objectContaining({
        requestId: 'req-shell',
        decision: 'deny',
        scope: 'once',
      }),
    ]);
    await rtOptIn.stop();
  });

  it('auto-allows unAgent 0.2.0 agent coordination tools by default and denies them when disabled', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dreamux-ua-agent-tools-'));
    tempDirs.push(dir);
    const bin = await writeFakeDaemonScript(dir, FAKE_DAEMON_SERVER);

    const runScenario = async (
      patch: Partial<UnagentConfig>,
      mcpServers: readonly AgentRuntimeMcpServer[] = [],
    ): Promise<Record<string, string>> => {
      const { context } = makeContext(dir, bin, {
        mcpServers,
        config: {
          ...defaultUnagentConfig(),
          bin,
          extra_env: { FAKE_MODE: 'approval_agent' },
          ...patch,
        },
      });
      const runtime = new UnagentRuntime(context);
      await runtime.start();
      const admission = await runtime.submit({ text: 'delegate work' });
      if (admission.status !== 'submitted') {
        throw new Error('expected submitted');
      }
      const settlement = await admission.submission.settled;
      await runtime.stop();
      if (
        settlement.kind !== 'completion' ||
        settlement.completion.status !== 'completed'
      ) {
        throw new Error('expected completed');
      }
      const approvals = JSON.parse(
        settlement.completion.resultText ?? '[]',
      ) as { requestId: string; decision: string }[];
      return Object.fromEntries(
        approvals.map((entry) => [entry.requestId, entry.decision]),
      );
    };

    // Default config: the exact coordination names are allowed while the
    // Dreamux-injected MCP prefix stays opt-in (denied here).
    const byDefault = await runScenario({});
    expect(byDefault).toMatchObject({
      'req-start': 'allow',
      'req-kill': 'allow',
      'req-mcp': 'deny',
    });

    // Switch off: the coordination names return to the strict deny default.
    const disabled = await runScenario({ auto_approve_agent_tools: false });
    expect(disabled).toMatchObject({
      'req-start': 'deny',
      'req-kill': 'deny',
      'req-mcp': 'deny',
    });

    // The injected-MCP prefix behavior is independent and unchanged: opt-in
    // allows dreamux-team.* even while the agent-tool set is disabled.
    const mcpOptIn = await runScenario(
      {
        auto_approve_agent_tools: false,
        auto_approve_injected_mcp: true,
      },
      [{ name: 'team', command: 'node', args: [] }],
    );
    expect(mcpOptIn).toMatchObject({
      'req-start': 'deny',
      'req-kill': 'deny',
      'req-mcp': 'allow',
    });
  });

  it('observes an unbound background-peer turn.result without settling a submission', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dreamux-ua-bg-peer-'));
    tempDirs.push(dir);
    const bin = await writeFakeDaemonScript(dir, FAKE_DAEMON_SERVER);
    const { context, events } = makeContext(dir, bin, {
      config: {
        ...defaultUnagentConfig(),
        bin,
        extra_env: { FAKE_MODE: 'background_peer' },
      },
    });

    const runtime = new UnagentRuntime(context);
    await runtime.start();
    const admission = await runtime.submit({ text: 'launch a detached agent' });
    if (admission.status !== 'submitted') {
      throw new Error('expected submitted');
    }
    const parentSettlement = await admission.submission.settled;
    expect(parentSettlement).toMatchObject({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'PARENT_ANSWER' },
    });

    // The detached child's peer note opens a turn with no Dreamux submission;
    // wait for its independently observed terminal result.
    const deadline = Date.now() + 4000;
    while (events.filter((event) => event.kind === 'turn.result').length < 2) {
      if (Date.now() > deadline) {
        throw new Error(
          'timed out waiting for the background peer turn.result',
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const turnResults = events.filter(
      (event): event is Extract<AgentRuntimeEvent, { kind: 'turn.result' }> =>
        event.kind === 'turn.result',
    );
    expect(turnResults).toHaveLength(2);
    expect(turnResults[0]!.completion).toEqual({
      status: 'completed',
      resultText: 'PARENT_ANSWER',
    });
    expect(turnResults[1]!.completion).toEqual({
      status: 'completed',
      resultText: 'BACKGROUND_PEER_RESULT',
    });

    // The parent submission keeps its own completion identity; the unbound
    // peer result must not overwrite or settle it.
    if (parentSettlement.kind !== 'completion') {
      throw new Error('expected parent completion');
    }
    expect(parentSettlement.completion).toBe(turnResults[0]!.completion);
    expect(parentSettlement.completion).not.toBe(turnResults[1]!.completion);

    await runtime.stop();
  });

  it('fails loudly on setup mode, missing session.options capability, or missing resume session', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dreamux-ua-err-'));
    tempDirs.push(dir);
    const bin = await writeFakeDaemonScript(dir, FAKE_DAEMON_SERVER);

    const setupRt = new UnagentRuntime(
      makeContext(dir, bin, {
        config: {
          ...defaultUnagentConfig(),
          bin,
          extra_env: { FAKE_MODE: 'setup_required' },
        },
      }).context,
    );
    await expect(setupRt.start()).rejects.toThrow(/setup mode/i);

    const noCapRt = new UnagentRuntime(
      makeContext(dir, bin, {
        skillSources: [{ name: 'core', path: dir, source: 'dreamux-core' }],
        config: {
          ...defaultUnagentConfig(),
          bin,
          extra_env: { FAKE_MODE: 'no_session_options' },
        },
      }).context,
    );
    await expect(noCapRt.start()).rejects.toThrow(/session\.options/);

    const noHostRt = new UnagentRuntime(
      makeContext(dir, bin, {
        config: {
          ...defaultUnagentConfig(),
          bin,
          extra_env: { FAKE_MODE: 'no_host_controls' },
        },
      }).context,
    );
    await expect(noHostRt.start()).rejects.toThrow(/session\.hostControls/);

    const missingResumeRt = new UnagentRuntime(
      makeContext(dir, bin, {
        identity: { runtimeId: 'rt-res', sessionId: 'sess-gone' },
        config: {
          ...defaultUnagentConfig(),
          bin,
          extra_env: { FAKE_MODE: 'resume_missing' },
        },
      }).context,
    );
    await expect(missingResumeRt.start()).rejects.toThrow(/session not found/i);
  });

  it('gates outputSchema on the turn.outputSchema capability', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dreamux-ua-os-cap-'));
    tempDirs.push(dir);
    const bin = await writeFakeDaemonScript(dir, FAKE_DAEMON_SERVER);
    const schema = {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
    };
    const rt = new UnagentRuntime(
      makeContext(dir, bin, {
        outputSchema: schema,
        config: {
          ...defaultUnagentConfig(),
          bin,
          extra_env: { FAKE_MODE: 'normal' },
        },
      }).context,
    );
    let err: unknown;
    try {
      await rt.start();
    } catch (cause) {
      err = cause;
    }
    expect(isUnsupportedFeatureError(err, 'outputSchema')).toBe(true);
  });

  it('passes outputSchema through session.create when advertised', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dreamux-ua-os-pass-'));
    tempDirs.push(dir);
    const bin = await writeFakeDaemonScript(dir, FAKE_DAEMON_SERVER);
    const schema = {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
    };
    const { context } = makeContext(dir, bin, {
      outputSchema: schema,
      config: {
        ...defaultUnagentConfig(),
        bin,
        extra_env: { FAKE_MODE: 'output_schema' },
      },
    });
    const rt = new UnagentRuntime(context);
    await rt.start();
    const admission = await rt.submit({ text: 'go' });
    expect(admission.status).toBe('submitted');
    if (admission.status !== 'submitted') throw new Error('expected submitted');
    const settlement = await admission.submission.settled;
    expect(settlement.kind).toBe('completion');
    if (
      settlement.kind !== 'completion' ||
      settlement.completion.status !== 'completed'
    ) {
      throw new Error('expected completed');
    }
    expect(settlement.completion.resultText).toBe(
      JSON.stringify({ answer: '42' }),
    );
    expect(JSON.parse(settlement.completion.resultText ?? 'null')).toEqual({
      answer: '42',
    });
    await rt.stop();
  });

  it('ignores session.delta and emits one completed assistant.message per model/message', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dreamux-ua-stream-'));
    tempDirs.push(dir);
    const bin = await writeFakeDaemonScript(dir, FAKE_DAEMON_SERVER);
    const { context, events } = makeContext(dir, bin, {
      config: {
        ...defaultUnagentConfig(),
        bin,
        extra_env: { FAKE_MODE: 'streaming' },
      },
    });
    const rt = new UnagentRuntime(context);
    await rt.start();
    const admission = await rt.submit({ text: 'stream' });
    if (admission.status !== 'submitted') throw new Error('expected submitted');
    await admission.submission.settled;
    // session.delta snapshots are ignored (they would flood card consumers);
    // exactly one completed assistant.message is emitted with a monotonic id.
    const messages = events.filter((e) => e.kind === 'assistant.message');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      id: expect.stringMatching(/^unagent-[0-9a-f]{8}-msg-1$/),
      text: 'hello',
    });
    expect(
      events.some(
        (e) =>
          e.kind === 'assistant.message' && e.id.startsWith('unagent-stream-'),
      ),
    ).toBe(false);
    await rt.stop();
  });

  it('forwards model, cross-provider model, and effort on session.create and session.resume', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dreamux-ua-model-'));
    tempDirs.push(dir);
    const bin = await writeFakeDaemonScript(dir, FAKE_DAEMON_SERVER);

    const runAttach = async (
      configPatch: Partial<UnagentConfig>,
      sessionId: string | null = null,
    ): Promise<{
      createParams: Record<string, unknown> | null;
      resumeParams: Record<string, unknown> | null;
    }> => {
      const { context } = makeContext(dir, bin, {
        identity: { runtimeId: 'rt-model', sessionId },
        config: {
          ...defaultUnagentConfig(),
          bin,
          extra_env: { FAKE_MODE: 'capture_attach' },
          ...configPatch,
        },
      });
      const rt = new UnagentRuntime(context);
      await rt.start();
      const admission = await rt.submit({ text: 'inspect' });
      if (admission.status !== 'submitted') {
        throw new Error('expected submitted');
      }
      const settlement = await admission.submission.settled;
      await rt.stop();
      if (
        settlement.kind !== 'completion' ||
        settlement.completion.status !== 'completed'
      ) {
        throw new Error('expected completed');
      }
      return JSON.parse(settlement.completion.resultText ?? '{}') as {
        createParams: Record<string, unknown> | null;
        resumeParams: Record<string, unknown> | null;
      };
    };

    // Default: omit model and reasoningEffort on both create and resume so
    // unAgent settings.toml applies.
    const omitted = await runAttach({});
    expect(omitted.createParams).not.toHaveProperty('model');
    expect(omitted.createParams).not.toHaveProperty('reasoningEffort');

    const omittedResume = await runAttach({}, 'sess-omitted');
    expect(omittedResume.resumeParams).toMatchObject({
      sessionId: 'sess-omitted',
    });
    expect(omittedResume.resumeParams).not.toHaveProperty('model');
    expect(omittedResume.resumeParams).not.toHaveProperty('reasoningEffort');

    // Effort alone (without model/provider) on both create and resume.
    const effortOnlyCreate = await runAttach({ effort: 'low' });
    expect(effortOnlyCreate.createParams).not.toHaveProperty('model');
    expect(effortOnlyCreate.createParams).toMatchObject({
      reasoningEffort: 'low',
    });

    const effortOnlyResume = await runAttach({ effort: 'low' }, 'sess-effort');
    expect(effortOnlyResume.resumeParams).not.toHaveProperty('model');
    expect(effortOnlyResume.resumeParams).toMatchObject({
      sessionId: 'sess-effort',
      reasoningEffort: 'low',
    });

    // String model + effort on session.create.
    const stringModel = await runAttach({
      model: 'my-model',
      effort: 'high',
    });
    expect(stringModel.createParams).toMatchObject({
      model: 'my-model',
      reasoningEffort: 'high',
    });

    // Cross-provider { provider, model } + effort on both create and resume.
    const crossCreate = await runAttach({
      provider: 'openai',
      model: 'gpt-5.4',
      effort: 'medium',
    });
    expect(crossCreate.createParams).toMatchObject({
      model: { provider: 'openai', model: 'gpt-5.4' },
      reasoningEffort: 'medium',
    });

    const crossResume = await runAttach(
      {
        provider: 'openai',
        model: 'gpt-5.4',
        effort: 'medium',
      },
      'sess-existing',
    );
    expect(crossResume.resumeParams).toMatchObject({
      sessionId: 'sess-existing',
      model: { provider: 'openai', model: 'gpt-5.4' },
      reasoningEffort: 'medium',
    });
  });
});

describe('UnagentLiveActivity cumulative cache and speed telemetry', () => {
  it('accumulates paired cache and speed counters across replay and live events without double-counting cached input', () => {
    const events: AgentRuntimeEvent[] = [];
    const activity = new UnagentLiveActivity((event) => {
      events.push(event);
    });
    activity.setContextWindow(128_000);

    // Seed from session.resume replay:
    // 1. Legacy event without timing or cached: counts toward total input/output only.
    // 2. Historical timed + cached event: counts toward paired cache and speed counters.
    activity.seedUsageFromEvents([
      {
        type: 'model/usage',
        turnId: 't-old-1',
        step: 1,
        usage: { input: 5_000, output: 9_000 },
      },
      {
        type: 'model/usage',
        turnId: 't-old-2',
        step: 1,
        usage: { input: 1_000, output: 100, cached: 800 },
        timing: { generationMs: 2_000 },
      },
    ]);

    // Live turn:
    // 1. Zero-length timing window is ignored for speed, while cached=0 still counts in cacheBase.
    activity.onSessionEvent({
      type: 'model/usage',
      turnId: 't-live',
      step: 1,
      usage: { input: 2_000, output: 50, cached: 0 },
      timing: { generationMs: 0 },
    });
    // 2. Normal timed + cached request.
    activity.onSessionEvent({
      type: 'model/usage',
      turnId: 't-live',
      step: 2,
      usage: { input: 3_000, output: 300, cached: 2_200 },
      timing: { generationMs: 3_000 },
    });

    activity.flushTurnUsage('t-live', 1_700_000_000_000);

    expect(events).toEqual([
      {
        kind: 'token.usage',
        id: 't-live',
        occurredAt: 1_700_000_000_000,
        // input already includes cached across all providers (5000 + 1000 + 2000 + 3000)
        inputTokens: 11_000,
        outputTokens: 9_450,
        context: { usedTokens: 3_000, windowTokens: 128_000 },
        // Only requests reporting `cached` (1000 + 2000 + 3000 = 6000; cached = 800 + 0 + 2200 = 3000)
        cache: { cachedTokens: 3_000, cacheBaseTokens: 6_000 },
        // Only requests with positive `generationMs` (100 + 300 = 400 over 2000 + 3000 = 5000ms)
        speed: { outputTokens: 400, generationMs: 5_000 },
      },
    ]);

    // Second turn without cache or timing telemetry: total counters advance while
    // prior cumulative cache and speed counters survive across flushes.
    activity.onSessionEvent({
      type: 'model/usage',
      turnId: 't-live-2',
      step: 1,
      usage: { input: 4_000, output: 150 },
    });
    activity.flushTurnUsage('t-live-2', 1_700_000_000_100);

    expect(events[1]).toEqual({
      kind: 'token.usage',
      id: 't-live-2',
      occurredAt: 1_700_000_000_100,
      inputTokens: 15_000,
      outputTokens: 9_600,
      context: { usedTokens: 4_000, windowTokens: 128_000 },
      cache: { cachedTokens: 3_000, cacheBaseTokens: 6_000 },
      speed: { outputTokens: 400, generationMs: 5_000 },
    });
  });

  it('omits cache and speed when events carry neither telemetry field', () => {
    const events: AgentRuntimeEvent[] = [];
    const activity = new UnagentLiveActivity((event) => {
      events.push(event);
    });
    activity.onSessionEvent({
      type: 'model/usage',
      turnId: 't-plain',
      step: 1,
      usage: { input: 400, output: 80 },
    });
    activity.flushTurnUsage('t-plain', 1_700_000_000_001);

    expect(events).toEqual([
      {
        kind: 'token.usage',
        id: 't-plain',
        occurredAt: 1_700_000_000_001,
        inputTokens: 400,
        outputTokens: 80,
        context: { usedTokens: 400, windowTokens: null },
      },
    ]);
    const usage = events[0];
    expect(usage?.kind).toBe('token.usage');
    if (usage?.kind === 'token.usage') {
      expect('cache' in usage).toBe(false);
      expect('speed' in usage).toBe(false);
    }
  });

  it('emits turn.ended(failed) on real daemon crash, interrupted on silent shutdown drop, and suppresses turn.ended during failed start rollback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dreamux-ua-err-parity-'));
    tempDirs.push(dir);
    const bin = await writeFakeDaemonScript(dir, FAKE_DAEMON_SERVER);

    // 1. Failed start rollback (setupRequired) must emit no turn.ended so
    // Core's projectFailedEnd owns the real startup error.
    const setupCtx = makeContext(dir, bin, {
      config: {
        ...defaultUnagentConfig(),
        bin,
        extra_env: { FAKE_MODE: 'setup_required' },
      },
    });
    const rtSetup = new UnagentRuntime(setupCtx.context);
    await expect(rtSetup.start()).rejects.toThrow('setup mode');
    await rtSetup.stop();
    expect(
      setupCtx.events.filter((event) => event.kind === 'turn.ended'),
    ).toEqual([]);

    // 2. Deliberate stop() when daemon closes socket without replying to
    // daemon.shutdown must emit interrupted (never failed) exactly once.
    const shutdownCtx = makeContext(dir, bin, {
      config: {
        ...defaultUnagentConfig(),
        bin,
        extra_env: { FAKE_MODE: 'shutdown_drop' },
      },
    });
    const rtShutdown = new UnagentRuntime(shutdownCtx.context);
    await rtShutdown.start();
    await rtShutdown.stop();
    expect(
      shutdownCtx.events.filter((event) => event.kind === 'turn.ended'),
    ).toEqual([
      expect.objectContaining({
        status: 'interrupted',
        reason: 'runtime stopped',
      }),
    ]);

    // 3. Unexpected daemon crash / socket drop mid-turn emits failed once,
    // and subsequent stop() emits no second turn.ended.
    const crashCtx = makeContext(dir, bin, {
      config: {
        ...defaultUnagentConfig(),
        bin,
        extra_env: { FAKE_MODE: 'crash_mid_turn' },
      },
    });
    const rtCrash = new UnagentRuntime(crashCtx.context);
    await rtCrash.start();
    const adm = await rtCrash.submit({ text: 'trigger crash' });
    if (adm.status !== 'submitted') throw new Error('expected submitted');
    const settled = await adm.submission.settled;
    expect(settled.kind).toBe('failed');
    await rtCrash.stop();
    expect(
      crashCtx.events.filter((event) => event.kind === 'turn.ended'),
    ).toEqual([
      expect.objectContaining({
        status: 'failed',
        reason: expect.any(String),
      }),
    ]);
  });
});

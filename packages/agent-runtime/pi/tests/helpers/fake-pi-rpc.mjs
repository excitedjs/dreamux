#!/usr/bin/env node
/**
 * Deterministic fake `pi --mode rpc` subprocess for contract and regression
 * tests. Mirrors `@earendil-works/pi-coding-agent@1.7.0` RPC behaviors:
 * - async `_preparePrompt` delay (exposes B1 if host does not serialize prompt ACKs);
 * - `abort` preserves queued steer/followUp unless `clear_queue` was called (B2);
 * - optional pre-handshake blocking `extension_ui_request` (B10);
 * - optional null `sessionFile` for `--no-session` (B7a);
 * - optional exit immediately after `get_state` / `get_session_stats` (B4);
 * - tool-calling turn followed by text-less final assistant message (N1);
 * - `message_end` with `role: "toolResult"` carrying `usage`.
 */
import { readFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  process.stdout.write(`${process.env.FAKE_PI_VERSION ?? '1.7.0'}\n`);
  process.exit(0);
}

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

if (process.env.FAKE_PI_STARTUP_DIALOG === '1') {
  // Mirrors Pi 1.7.0 rpc-mode.js:306,663 where a session_start dialog emits
  // before the stdin line reader is attached.
  send({
    type: 'extension_ui_request',
    id: 'startup-dlg-1',
    method: 'confirm',
    title: 'Trust?',
    message: 'Allow startup action?',
  });
  setInterval(() => undefined, 60_000);
}

function argValue(flag) {
  const idx = argv.indexOf(flag);
  return idx !== -1 && idx + 1 < argv.length ? argv[idx + 1] : null;
}

let sessionId = process.env.FAKE_PI_SESSION_ID ?? 'fake-pi-session-001';
const sessionArg = argValue('--session');
if (sessionArg && !process.env.FAKE_PI_SESSION_ID) {
  try {
    const first = readFileSync(sessionArg, 'utf8').split('\n')[0];
    const header = JSON.parse(first);
    if (header && typeof header.id === 'string') {
      sessionId = header.id;
    }
  } catch {
    process.stderr.write(`Error: cannot open session ${sessionArg}\n`);
    process.exit(1);
  }
}

const seedInput = Number(process.env.FAKE_PI_SEED_INPUT ?? '0');
const seedOutput = Number(process.env.FAKE_PI_SEED_OUTPUT ?? '0');
const contextWindow = Number(process.env.FAKE_PI_CONTEXT_WINDOW ?? '200000');
const noSession =
  argv.includes('--no-session') || process.env.FAKE_PI_NO_SESSION === '1';

let isStreaming = false;
let activeTimer = null;
let activeTurnMessages = [];
let pendingQueue = [];
let pendingDialogResolve = null;

function finishRun({ aborted, errorMessage, text }) {
  isStreaming = false;
  if (activeTimer !== null) {
    clearTimeout(activeTimer);
    activeTimer = null;
  }
  if (!aborted) {
    const combined = [...activeTurnMessages, ...pendingQueue];
    pendingQueue = [];
    if (errorMessage) {
      send({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage,
          usage: {
            input: 10,
            output: 2,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 12,
          },
          timestamp: Date.now(),
        },
      });
    } else {
      const finalText = typeof text === 'function' ? text(combined) : text;
      send({
        type: 'message_end',
        message: {
          role: 'assistant',
          content:
            finalText !== null ? [{ type: 'text', text: finalText }] : [],
          stopReason: 'stop',
          usage: {
            input: 100,
            output: 25,
            cacheRead: 50,
            cacheWrite: 10,
            totalTokens: 185,
          },
          timestamp: Date.now(),
        },
      });
    }
    send({ type: 'agent_end', messages: [], willRetry: false });
  }
  // Note: on abort, Pi leaves `pendingQueue` intact unless `clear_queue` ran!
  send({ type: 'agent_settled', aborted });
  activeTurnMessages = [];
}

async function handlePrompt(cmd) {
  const msg = String(cmd.message ?? '');
  if (msg === 'FAIL_PREFLIGHT') {
    send({
      id: cmd.id,
      type: 'response',
      command: 'prompt',
      success: false,
      error: 'No API key configured',
    });
    return;
  }
  if (msg === 'CRASH_BEFORE_RESPONSE') {
    process.exit(2);
  }
  if (msg === 'HANDLED_BY_EXTENSION') {
    send({
      id: cmd.id,
      type: 'response',
      command: 'prompt',
      success: true,
      data: { disposition: 'handled' },
    });
    return;
  }

  // Simulate Pi's async `_preparePrompt` window so unserialized concurrent
  // idle prompts would both observe `isStreaming === false` (B1).
  if (msg.startsWith('ASYNC_IDLE:')) {
    const wasStreaming = isStreaming;
    await new Promise((r) => setTimeout(r, 25));
    if (wasStreaming) {
      pendingQueue.push({ text: msg, behavior: cmd.streamingBehavior ?? null });
      send({
        id: cmd.id,
        type: 'response',
        command: 'prompt',
        success: true,
        data: { disposition: 'queued' },
      });
      return;
    }
    if (isStreaming) {
      // Unserialized concurrent idle call collided with an already-started run!
      send({
        id: cmd.id,
        type: 'response',
        command: 'prompt',
        success: true,
        data: { disposition: 'started' },
      });
      send({ type: 'agent_settled', aborted: false });
      return;
    }
    isStreaming = true;
    activeTurnMessages = [
      { text: msg, behavior: cmd.streamingBehavior ?? null },
    ];
    send({
      id: cmd.id,
      type: 'response',
      command: 'prompt',
      success: true,
      data: { disposition: 'started' },
    });
    send({ type: 'agent_start' });
    activeTimer = setTimeout(() => {
      finishRun({
        aborted: false,
        text: (all) => all.map((m) => `${m.behavior}:${m.text}`).join('|'),
      });
    }, 60);
    return;
  }

  if (isStreaming) {
    pendingQueue.push({
      text: msg,
      behavior: cmd.streamingBehavior ?? null,
    });
    send({
      id: cmd.id,
      type: 'response',
      command: 'prompt',
      success: true,
      data: { disposition: 'queued' },
    });
    return;
  }
  isStreaming = true;
  activeTurnMessages = [{ text: msg, behavior: cmd.streamingBehavior ?? null }];

  if (msg === 'FAST_SINGLE_CHUNK') {
    const lines = [
      {
        id: cmd.id,
        type: 'response',
        command: 'prompt',
        success: true,
        data: { disposition: 'started' },
      },
      { type: 'agent_start' },
      {
        type: 'message_start',
        message: { role: 'assistant', content: [], stopReason: 'pending' },
      },
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'fast-reply' }],
          stopReason: 'stop',
          usage: {
            input: 20,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 25,
          },
        },
      },
      { type: 'agent_end', messages: [], willRetry: false },
      { type: 'agent_settled', aborted: false },
    ];
    isStreaming = false;
    activeTurnMessages = [];
    process.stdout.write(`${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
    return;
  }

  send({
    id: cmd.id,
    type: 'response',
    command: 'prompt',
    success: true,
    data: { disposition: 'started' },
  });
  send({ type: 'agent_start' });

  if (msg === 'RICH_TURN') {
    send({ type: 'session_info_changed', name: 'Pi Refactor Topic' });
    send({
      type: 'message_start',
      message: { role: 'assistant', content: [], stopReason: 'pending' },
    });
    send({
      type: 'message_update',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
      },
      assistantMessageEvent: {
        type: 'thinking_delta',
        contentIndex: 0,
        delta: 'Step 1. ',
      },
    });
    send({
      type: 'message_update',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
      },
      assistantMessageEvent: {
        type: 'thinking_delta',
        contentIndex: 0,
        delta: 'Step 2.',
      },
    });
    send({
      type: 'message_update',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
      },
      assistantMessageEvent: {
        type: 'thinking_end',
        contentIndex: 0,
        content: 'Step 1. Step 2.',
      },
    });
    send({
      type: 'tool_execution_start',
      toolCallId: 'call_bash_1',
      toolName: 'bash',
      args: { command: 'echo hello' },
    });
    send({
      type: 'tool_execution_end',
      toolCallId: 'call_bash_1',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'hello\n' }] },
      isError: false,
    });
    send({
      type: 'message_end',
      message: {
        role: 'toolResult',
        toolCallId: 'call_bash_1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'hello\n' }],
        isError: false,
        usage: {
          input: 15,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 20,
        },
      },
    });
    send({
      type: 'tool_execution_start',
      toolCallId: 'call_mcp_1',
      toolName: 'mcp__dreamux_teammate__list',
      args: { status: 'all' },
    });
    send({
      type: 'tool_execution_end',
      toolCallId: 'call_mcp_1',
      toolName: 'mcp__dreamux_teammate__list',
      result: { content: [{ type: 'text', text: 'boom' }] },
      isError: true,
    });
    send({
      type: 'compaction_end',
      reason: 'threshold',
      aborted: false,
      willRetry: false,
      result: {
        summary: 'compacted',
        firstKeptEntryId: 'e1',
        tokensBefore: 1000,
        usage: {
          input: 30,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 40,
        },
      },
    });
    finishRun({
      aborted: false,
      text: `done:${argv.includes('-e') ? 'mcp' : 'nomcp'}:${process.env.DREAMUX_PI_MCP_SERVERS ? 'env' : 'noenv'}`,
    });
    return;
  }

  if (msg === 'TOOL_THEN_THINKING_ONLY') {
    // First assistant message has transition text before tool call, final
    // assistant message has only thinking (no text) -> resultText must be null (N1).
    send({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me check that.' },
          {
            type: 'toolCall',
            id: 'tc-1',
            name: 'read',
            arguments: { path: 'a.txt' },
          },
        ],
        stopReason: 'toolUse',
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
        },
      },
    });
    send({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'Done.' }],
        stopReason: 'stop',
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
        },
      },
    });
    isStreaming = false;
    activeTurnMessages = [];
    send({ type: 'agent_end', messages: [], willRetry: false });
    send({ type: 'agent_settled', aborted: false });
    return;
  }

  if (msg === 'STRUCTURED_OK') {
    // First attempt fails schema validation (isError: true) -> must be ignored.
    send({
      type: 'tool_execution_start',
      toolCallId: 'so-bad',
      toolName: 'dreamux_structured_output',
      args: { ok: 'wrong-type' },
    });
    send({
      type: 'tool_execution_end',
      toolCallId: 'so-bad',
      toolName: 'dreamux_structured_output',
      result: {
        content: [{ type: 'text', text: 'Validation failed' }],
      },
      isError: true,
    });
    // Retry succeeds and terminates turn without extra follow-up assistant text.
    const json = JSON.stringify({
      ok: true,
      count: 3,
      env: Boolean(process.env.DREAMUX_PI_OUTPUT_SCHEMA),
      ext: argv.includes('-e'),
    });
    send({
      type: 'tool_execution_start',
      toolCallId: 'so-ok',
      toolName: 'dreamux_structured_output',
      args: { ok: true, count: 3 },
    });
    send({
      type: 'tool_execution_end',
      toolCallId: 'so-ok',
      toolName: 'dreamux_structured_output',
      result: {
        content: [{ type: 'text', text: json }],
        details: { dreamuxStructuredOutput: true, json },
      },
      isError: false,
    });
    send({
      type: 'message_end',
      message: {
        role: 'toolResult',
        toolCallId: 'so-ok',
        toolName: 'dreamux_structured_output',
        content: [{ type: 'text', text: json }],
        details: { dreamuxStructuredOutput: true, json },
        isError: false,
      },
    });
    isStreaming = false;
    activeTurnMessages = [];
    send({ type: 'agent_end', messages: [], willRetry: false });
    send({ type: 'agent_settled', aborted: false });
    return;
  }

  if (msg === 'STRUCTURED_MISSING') {
    finishRun({ aborted: false, text: 'plain text instead of tool call' });
    return;
  }

  if (msg === 'NATIVE_ERROR') {
    finishRun({
      aborted: false,
      errorMessage: 'Upstream 500 error',
      text: null,
    });
    return;
  }

  if (msg === 'DIALOG_TEST') {
    const dialogId = 'dlg-1';
    const dialogPromise = new Promise((resolve) => {
      pendingDialogResolve = resolve;
    });
    send({
      type: 'extension_ui_request',
      id: dialogId,
      method: 'confirm',
      title: 'Confirm?',
      message: 'Proceed?',
    });
    const response = await dialogPromise;
    finishRun({
      aborted: false,
      text: `dialog:${response.cancelled === true ? 'cancelled' : 'other'}`,
    });
    return;
  }

  if (msg === 'TRIGGER_BACKGROUND') {
    finishRun({ aborted: false, text: 'foreground-done' });
    setTimeout(() => {
      send({ type: 'agent_start' });
      send({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'background-news' }],
          stopReason: 'stop',
          usage: {
            input: 10,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 15,
          },
        },
      });
      send({ type: 'agent_settled', aborted: false });
    }, 20);
    return;
  }

  if (msg.startsWith('SLOW:')) {
    const delayMs = Number(msg.slice(5)) || 250;
    activeTimer = setTimeout(() => {
      finishRun({
        aborted: false,
        text: (all) => all.map((m) => `${m.behavior}:${m.text}`).join('|'),
      });
    }, delayMs);
    return;
  }

  if (msg === 'UNICODE_LINE_SEP') {
    finishRun({ aborted: false, text: 'a\u2028b\u2029c' });
    return;
  }

  finishRun({
    aborted: false,
    text: (all) =>
      `echo:${all.map((m) => `${m.behavior}:${m.text}`).join('|')}`,
  });
}

if (process.env.FAKE_PI_STARTUP_DIALOG !== '1') {
  const decoder = new StringDecoder('utf8');
  let buf = '';
  process.stdin.on('data', (chunk) => {
    buf += decoder.write(chunk);
    let idx = buf.indexOf('\n');
    while (idx !== -1) {
      let line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.length > 0) {
        const cmd = JSON.parse(line);
        if (cmd.type === 'extension_ui_response') {
          if (pendingDialogResolve) {
            const r = pendingDialogResolve;
            pendingDialogResolve = null;
            r(cmd);
          }
        } else if (cmd.type === 'get_state') {
          send({
            id: cmd.id,
            type: 'response',
            command: 'get_state',
            success: true,
            data: {
              sessionId,
              sessionFile: noSession
                ? undefined
                : (sessionArg ?? `/tmp/${sessionId}.jsonl`),
              isStreaming,
              model: { id: 'mock', provider: 'mock', contextWindow },
            },
          });
        } else if (cmd.type === 'get_session_stats') {
          send({
            id: cmd.id,
            type: 'response',
            command: 'get_session_stats',
            success: true,
            data: {
              sessionId,
              tokens: {
                input: seedInput,
                output: seedOutput,
                cacheRead: 0,
                cacheWrite: 0,
                total: seedInput + seedOutput,
              },
              contextUsage: { tokens: null, contextWindow, percent: null },
            },
          });
          if (process.env.FAKE_PI_EXIT_AFTER_STATS === '1') {
            process.stdout.write('', () => process.exit(1));
          }
        } else if (cmd.type === 'prompt') {
          void handlePrompt(cmd);
        } else if (cmd.type === 'clear_queue') {
          const steering = pendingQueue
            .filter((item) => item.behavior !== 'followUp')
            .map((item) => item.text);
          const followUp = pendingQueue
            .filter((item) => item.behavior === 'followUp')
            .map((item) => item.text);
          pendingQueue = [];
          send({
            id: cmd.id,
            type: 'response',
            command: 'clear_queue',
            success: true,
            data: { steering, followUp },
          });
        } else if (cmd.type === 'abort') {
          if (isStreaming) {
            if (process.env.FAKE_PI_EXTENSION_CONTINUE_ON_ABORT === '1') {
              // Mirrors Pi 1.7.0: abort() synchronously flags abort and awaits
              // waitForIdle() on a microtask; an extension on agent_settled
              // starts a continuation run inspecting pendingQueue BEFORE abort
              // replies! Only an atomic abort+clear_queue chunk drains the
              // queue ahead of that microtask.
              queueMicrotask(() => {
                finishRun({ aborted: true, text: null });
                const leaked = pendingQueue.map((item) => item.text).join(',');
                pendingQueue = [];
                send({ type: 'agent_start' });
                send({
                  type: 'message_end',
                  message: {
                    role: 'assistant',
                    content: [
                      {
                        type: 'text',
                        text: `ext-continuation:queue=${leaked}`,
                      },
                    ],
                    stopReason: 'stop',
                    usage: {
                      input: 5,
                      output: 5,
                      cacheRead: 0,
                      cacheWrite: 0,
                      totalTokens: 10,
                    },
                  },
                });
                send({ type: 'agent_settled', aborted: false });
                send({
                  id: cmd.id,
                  type: 'response',
                  command: 'abort',
                  success: true,
                });
              });
            } else {
              finishRun({ aborted: true, text: null });
              send({
                id: cmd.id,
                type: 'response',
                command: 'abort',
                success: true,
              });
            }
          } else {
            send({
              id: cmd.id,
              type: 'response',
              command: 'abort',
              success: true,
            });
          }
        }
      }
      idx = buf.indexOf('\n');
    }
  });

  process.stdin.on('end', () => {
    process.exit(0);
  });
}

import { EventEmitter } from 'node:events';

import { describe, expect, it } from 'vitest';

import { UnagentRpcClient } from '../src/rpc.js';

const silentLogger = {
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
  trace: () => undefined,
  child: () => silentLogger,
} as never;

interface MockSocket extends EventEmitter {
  write: (chunk: unknown) => boolean;
  destroyed: boolean;
  writableEnded: boolean;
  destroy: () => void;
}

function setup() {
  const frames: Array<Record<string, unknown>> = [];
  const events: Array<Record<string, unknown>> = [];
  const socket = new EventEmitter() as MockSocket;
  socket.destroyed = false;
  socket.writableEnded = false;
  socket.destroy = () => undefined;
  socket.write = (chunk: unknown) => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      frames.push(JSON.parse(line) as Record<string, unknown>);
    }
    return true;
  };
  const client = new UnagentRpcClient(
    socket as never,
    (e) => events.push(e as Record<string, unknown>),
    silentLogger,
    [],
    () => undefined,
    [],
  );
  return { socket, frames, events, client };
}

const frame = (value: unknown) => JSON.stringify(value);

describe('resume response + live frames in one TCP chunk (race)', () => {
  it('applies attach before dispatching the same-chunk completion', async () => {
    const { socket, frames, events, client } = setup();
    const pending = client.resumeSession('root', {});
    const requestId = frames.find((f) => f.method === 'session.resume')
      ?.id as number;

    const chunk =
      [
        frame({
          jsonrpc: '2.0',
          id: requestId,
          result: {
            sessionId: 'root',
            lastSeq: 1,
            state: 'running',
            events: [],
          },
        }),
        frame({
          jsonrpc: '2.0',
          method: 'session.event',
          params: {
            sessionId: 'root',
            event: {
              seq: 2,
              type: 'model/message',
              partial: false,
              message: { text: 'LIVE' },
            },
          },
        }),
        frame({
          jsonrpc: '2.0',
          method: 'session.event',
          params: {
            sessionId: 'root',
            event: {
              seq: 3,
              type: 'turn/completed',
              turnId: 't',
              outcome: { status: 'completed' },
            },
          },
        }),
      ].join('\n') + '\n';

    socket.emit('data', chunk);
    await pending;

    const result = events.find((e) => e.kind === 'turn.result');
    expect(result).toBeDefined();
    expect(
      (result as { completion: { resultText: string | null } }).completion
        .resultText,
    ).toBe('LIVE');
  });

  it('answers a same-chunk child prompt with the child session id', () => {
    const { socket, frames, client } = setup();
    const pending = client.resumeSession('root', {});
    const requestId = frames.find((f) => f.method === 'session.resume')
      ?.id as number;

    const chunk =
      [
        frame({
          jsonrpc: '2.0',
          id: requestId,
          result: {
            sessionId: 'root',
            lastSeq: 1,
            state: 'running',
            events: [],
          },
        }),
        frame({
          jsonrpc: '2.0',
          method: 'agent.event',
          params: {
            sessionId: 'root',
            subagent: {
              sessionId: 'child-9',
              name: 'w',
              depth: 1,
              parentId: 'root',
            },
            event: {
              type: 'approval/requested',
              requestId: 'r1',
              name: 'shell',
            },
          },
        }),
      ].join('\n') + '\n';

    socket.emit('data', chunk);
    expect(pending).toBeInstanceOf(Promise);
    const respond = frames.find((f) => f.method === 'approval.respond');
    expect(respond?.params).toMatchObject({
      sessionId: 'child-9',
      requestId: 'r1',
      decision: 'deny',
    });
  });
});

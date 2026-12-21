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

function mockSocket(onWrite?: (frame: Record<string, unknown>) => void): {
  socket: MockSocket;
  frames: Array<Record<string, unknown>>;
} {
  const frames: Array<Record<string, unknown>> = [];
  const socket = new EventEmitter() as MockSocket;
  socket.destroyed = false;
  socket.writableEnded = false;
  socket.destroy = () => undefined;
  socket.write = (chunk: unknown) => {
    const text = String(chunk);
    for (const line of text.split('\n').filter(Boolean)) {
      const frame = JSON.parse(line) as Record<string, unknown>;
      frames.push(frame);
      onWrite?.(frame);
    }
    return true;
  };
  return { socket, frames };
}

function clientFor(socket: MockSocket): UnagentRpcClient {
  return new UnagentRpcClient(
    socket as never,
    () => undefined,
    silentLogger,
    [],
    () => undefined,
    [],
  );
}

describe('UnagentRpcClient child event routing (B3)', () => {
  it('answers child approval and user-input with the child session id', () => {
    const { socket, frames } = mockSocket();
    const client = clientFor(socket);
    (client as unknown as { sessionId: string }).sessionId = 'root';

    (
      client as unknown as {
        handleNotification: (m: string, p: unknown) => void;
      }
    ).handleNotification('agent.event', {
      sessionId: 'root',
      subagent: {
        sessionId: 'child-1',
        name: 'worker',
        depth: 1,
        parentId: 'root',
      },
      event: { type: 'approval/requested', requestId: 'ar', name: 'shell' },
    });
    (
      client as unknown as {
        handleNotification: (m: string, p: unknown) => void;
      }
    ).handleNotification('agent.event', {
      sessionId: 'root',
      subagent: { sessionId: 'child-1', name: 'worker' },
      event: { type: 'user-input/requested', requestId: 'ui' },
    });

    const approvals = frames.filter((f) => f.method === 'approval.respond');
    const inputs = frames.filter((f) => f.method === 'userInput.respond');
    expect(approvals[0]?.params).toMatchObject({
      sessionId: 'child-1',
      requestId: 'ar',
      decision: 'deny',
    });
    expect(inputs[0]?.params).toMatchObject({
      sessionId: 'child-1',
      requestId: 'ui',
      decision: { outcome: 'cancelled', reason: 'unavailable' },
    });
  });

  it('ignores agent.event addressed to another root session', () => {
    const { socket, frames } = mockSocket();
    const client = clientFor(socket);
    (client as unknown as { sessionId: string }).sessionId = 'root';
    (
      client as unknown as {
        handleNotification: (m: string, p: unknown) => void;
      }
    ).handleNotification('agent.event', {
      sessionId: 'other-root',
      subagent: { sessionId: 'child-1' },
      event: { type: 'approval/requested', requestId: 'ar', name: 'shell' },
    });
    expect(frames).toHaveLength(0);
  });
});

describe('UnagentRpcClient resume turn restoration (B2)', () => {
  it('restores activeTurn from replayed turn/started events', () => {
    const { socket } = mockSocket();
    const client = clientFor(socket);
    (
      client as unknown as { acceptAttach: (m: string, r: unknown) => unknown }
    ).acceptAttach('session.resume', {
      sessionId: 'root',
      lastSeq: 9,
      state: 'running',
      events: [
        { type: 'turn/started', turnId: 't1', inputIds: ['in-1'] },
        {
          type: 'model/message',
          turnId: 't1',
          partial: false,
          message: { text: 'partial' },
        },
      ],
    });
    const active = (
      client as unknown as {
        activeTurn: { turnId: string; inputIds: Set<string> };
      }
    ).activeTurn;
    expect(active.turnId).toBe('t1');
    expect([...active.inputIds]).toEqual(['in-1']);
  });

  it('opens a placeholder turn for snapshot-mode running resume with no events', () => {
    const { socket } = mockSocket();
    const client = clientFor(socket);
    (
      client as unknown as { acceptAttach: (m: string, r: unknown) => unknown }
    ).acceptAttach('session.resume', {
      sessionId: 'root',
      lastSeq: 12,
      state: 'running',
      events: [],
    });
    expect(
      (client as unknown as { activeTurn: unknown }).activeTurn,
    ).not.toBeNull();
  });

  it('binds a late steer to the restored turn and settles on completion', async () => {
    const { socket } = mockSocket((frame) => {
      // Answer turn.submit with an input id so submit() binds a pending gate.
      if (frame.method === 'turn.submit' && typeof frame.id === 'number') {
        queueMicrotask(() => {
          socket.emit(
            'data',
            JSON.stringify({
              jsonrpc: '2.0',
              id: frame.id,
              result: { inputId: 'in-9' },
            }) + '\n',
          );
        });
      }
    });
    const client = clientFor(socket);
    (client as unknown as { sessionId: string }).sessionId = 'root';
    (
      client as unknown as { acceptAttach: (m: string, r: unknown) => unknown }
    ).acceptAttach('session.resume', {
      sessionId: 'root',
      lastSeq: 1,
      state: 'running',
      events: [],
    });

    const admission = await client.submit({
      text: 'steer me',
    });
    expect(admission.status).toBe('submitted');
    if (admission.status !== 'submitted') throw new Error('expected submitted');

    const notify = (method: string, params: unknown) =>
      (
        client as unknown as {
          handleNotification: (m: string, p: unknown) => void;
        }
      ).handleNotification(method, params);

    notify('session.event', {
      sessionId: 'root',
      event: { type: 'turn/steered', turnId: 'resumed', inputIds: ['in-9'] },
    });
    notify('session.event', {
      sessionId: 'root',
      event: {
        type: 'turn/completed',
        turnId: 'resumed',
        outcome: { status: 'completed' },
      },
    });

    const settlement = await admission.submission.settled;
    expect(settlement.kind).toBe('completion');
  });
});

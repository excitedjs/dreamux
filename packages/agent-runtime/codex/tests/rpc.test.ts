import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';

import { CodexRpcClient } from '../src/rpc.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function stdioClient() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const received = createInterface({ input: stdin });
  const client = new CodexRpcClient({ stdin, stdout });
  cleanup.push(() => {
    client.close();
    received.close();
    stdin.destroy();
  });
  return { client, received, stdout, stdin };
}

describe('Codex stdio RPC', () => {
  it('routes split UTF-8 and multiple newline-delimited responses by request id', async () => {
    const { client, received, stdout } = stdioClient();
    await client.ready();
    const firstFrame = once(received, 'line');
    const first = client.request('first', { text: 'hello' });
    expect(JSON.parse((await firstFrame)[0])).toEqual({
      id: 1,
      method: 'first',
      params: { text: 'hello' },
    });
    const secondFrame = once(received, 'line');
    const second = client.request('second', {});
    expect(JSON.parse((await secondFrame)[0]).id).toBe(2);

    const frames = Buffer.from(
      `${JSON.stringify({ id: 2, result: '中文' })}\n` +
        `${JSON.stringify({ id: 1, result: 'first answer' })}\n`,
    );
    const split = frames.indexOf(Buffer.from('中文')) + 1;
    stdout.write(frames.subarray(0, split));
    stdout.write(frames.subarray(split));
    await expect(first).resolves.toBe('first answer');
    await expect(second).resolves.toBe('中文');
  });

  it('sends notifications and answers native server requests on the same pipe', async () => {
    const { client, received, stdout } = stdioClient();
    const notifications: unknown[] = [];
    client.onNotification((notification) => notifications.push(notification));
    client.setServerRequestHandler(async (request) => ({
      method: request.method,
    }));

    const initialized = once(received, 'line');
    client.notify('initialized', undefined);
    expect(JSON.parse((await initialized)[0])).toEqual({
      method: 'initialized',
    });

    const response = once(received, 'line');
    stdout.write('{"method":"turn/started","params":{"turnId":"turn-1"}}\n');
    stdout.write('{"method":"approval","id":42,"params":{}}\n');
    expect(JSON.parse((await response)[0])).toEqual({
      id: 42,
      result: { method: 'approval' },
    });
    expect(notifications).toEqual([
      { method: 'turn/started', params: { turnId: 'turn-1' } },
    ]);
  });

  it.each(['caller', 'stdout'] as const)(
    'rejects outstanding requests when %s closes the connection',
    async (closer) => {
      const { client, stdout, stdin } = stdioClient();
      const request = client.request('turn/start', {});
      const rejected = expect(request).rejects.toThrow(/closed/);
      if (closer === 'caller') {
        client.close();
        expect(stdin.writableEnded).toBe(true);
      } else {
        stdout.end();
      }
      await rejected;
      await expect(client.request('thread/start', {})).rejects.toThrow(
        /closed/,
      );
    },
  );

  it('tears down transport and rejects pending requests on malformed stdout frames', async () => {
    const { client, stdout, stdin } = stdioClient();
    const closed = new Promise<Error>((resolve) => client.onClose(resolve));
    const pending = client.request('turn/start', {});
    stdout.write('not json\n');
    await expect(pending).rejects.toThrow(/non-JSON frame/);
    expect((await closed).message).toMatch(/non-JSON frame/);
    expect(stdin.writableEnded).toBe(true);
  });

  it('rejects ready when constructed with already-ended streams', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    stdout.end();
    stdout.resume();
    await once(stdout, 'end');
    const client = new CodexRpcClient({ stdin, stdout });
    await expect(client.ready()).rejects.toThrow(
      /codex daemon closed the connection/,
    );
  });
});

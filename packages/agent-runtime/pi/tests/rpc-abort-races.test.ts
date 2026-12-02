import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import type { DreamuxLogger } from '@excitedjs/dreamux-types';

import { PiRpcClient } from '../src/rpc.js';

const silentLogger: DreamuxLogger = {
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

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

describe('PiRpcClient abort and clear_queue race regressions', () => {
  it('does not mark an already-delivered Dreamux submission stopped when clear_queue removes only an extension-injected entry E', async () => {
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
      })}\n${JSON.stringify({ type: 'agent_start' })}\n${JSON.stringify({
        type: 'message_start',
        message: { role: 'user', content: 'A' },
      })}\n`,
    );
    const admA = await pA;

    const pB = rpc.submit({ text: 'B', trigger: 'user' });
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
    if (admA.status !== 'submitted' || admB.status !== 'submitted') {
      throw new Error('expected submitted');
    }

    // B is delivered into the active turn by Pi, then an extension queues 'E'.
    stdout.write(
      `${JSON.stringify({
        type: 'message_start',
        message: { role: 'user', content: 'B' },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 10));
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
        data: { steering: ['E'], followUp: [] },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(sent.map((c) => c['type'])).toEqual([
      'prompt',
      'prompt',
      'clear_queue',
      'abort',
    ]);

    // Active turn (containing A and delivered B) completes naturally before abort arrives.
    stdout.write(
      `${JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'A+B' }],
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

    const expected = {
      kind: 'completion',
      completion: { status: 'completed', resultText: 'A+B' },
    };
    expect(await admA.submission.settled).toEqual(expected);
    expect(await admB.submission.settled).toEqual(expected);
    rpc.closeForStop();
  });

  it('re-clears the queue before abort when an in-flight prompt finishes an async input hook and becomes queued after clear_queue #1', async () => {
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

    const pB = rpc.submit({ text: 'B', trigger: 'user' });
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

    // Submit C; C is written to stdin but delayed in Pi's async `input` hook.
    const pC = rpc.submit({ text: 'C-hook', trigger: 'user' });
    await new Promise((r) => setTimeout(r, 10));
    expect(sent.map((c) => c['type'])).toEqual(['prompt', 'prompt', 'prompt']);

    const abortPromise = rpc.abort();
    await new Promise((r) => setTimeout(r, 10));
    expect(sent.map((c) => c['type'])).toEqual([
      'prompt',
      'prompt',
      'prompt',
      'clear_queue',
    ]);

    // C's async input hook resolves and queues C right before clear_queue #1's
    // response (which cleared only B) arrives.
    stdout.write(
      `${JSON.stringify({
        id: sent[2]!['id'],
        type: 'response',
        command: 'prompt',
        success: true,
        data: { disposition: 'queued' },
      })}\n${JSON.stringify({
        id: sent[3]!['id'],
        type: 'response',
        command: 'clear_queue',
        success: true,
        data: { steering: ['B'], followUp: [] },
      })}\n`,
    );
    const admC = await pC;
    expect(admA.status).toBe('submitted');
    expect(admB.status).toBe('submitted');
    expect(admC.status).toBe('submitted');
    if (
      admA.status !== 'submitted' ||
      admB.status !== 'submitted' ||
      admC.status !== 'submitted'
    ) {
      throw new Error('expected submitted');
    }
    await new Promise((r) => setTimeout(r, 10));

    // Because C became queued during abort, rpc MUST send a second clear_queue BEFORE abort!
    expect(sent.map((c) => c['type'])).toEqual([
      'prompt',
      'prompt',
      'prompt',
      'clear_queue',
      'clear_queue',
    ]);

    stdout.write(
      `${JSON.stringify({
        id: sent[4]!['id'],
        type: 'response',
        command: 'clear_queue',
        success: true,
        data: { steering: ['C-hook'], followUp: [] },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(sent.map((c) => c['type'])).toEqual([
      'prompt',
      'prompt',
      'prompt',
      'clear_queue',
      'clear_queue',
      'abort',
    ]);

    stdout.write(
      `${JSON.stringify({ type: 'agent_settled', aborted: true })}\n${JSON.stringify(
        {
          id: sent[5]!['id'],
          type: 'response',
          command: 'abort',
          success: true,
        },
      )}\n`,
    );
    await abortPromise;
    expect(await admA.submission.settled).toEqual({ kind: 'stopped' });
    expect(await admB.submission.settled).toEqual({ kind: 'stopped' });
    expect(await admC.submission.settled).toEqual({ kind: 'stopped' });
    rpc.closeForStop();
  });

  it('preserves the original clear_queue error when both clear_queue and abort fail', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const sent = collectJsonLines(stdin);
    const rpc = new PiRpcClient(stdin, stdout, () => undefined, silentLogger);

    const abortPromise = rpc.abort();
    await new Promise((r) => setTimeout(r, 10));
    expect(sent.map((c) => c['type'])).toEqual(['clear_queue']);

    // Simulate transport EIO during clear_queue -> closes stdin so subsequent abort gets PreWriteError.
    stdout.emit('error', new Error('simulated EIO during clear_queue'));

    await expect(abortPromise).rejects.toThrow(
      'simulated EIO during clear_queue',
    );
  });

  it('settles an undelivered queued submission stopped when Pi expands /skill or prompt templates before clear_queue', async () => {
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
      })}\n${JSON.stringify({ type: 'agent_start' })}\n${JSON.stringify({
        type: 'message_start',
        message: { role: 'user', content: 'A' },
      })}\n`,
    );
    const admA = await pA;

    const pB = rpc.submit({ text: '/skill:review', trigger: 'user' });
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
    if (admA.status !== 'submitted' || admB.status !== 'submitted') {
      throw new Error('expected submitted');
    }

    // Interrupt while B is still undelivered; Pi returns the expanded skill body
    // in clear_queue instead of the raw '/skill:review' input.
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
        data: {
          steering: ['<skill name="review">Expanded skill body</skill>'],
          followUp: [],
        },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(sent.map((c) => c['type'])).toEqual([
      'prompt',
      'prompt',
      'clear_queue',
      'abort',
    ]);

    // Active run A finishes naturally before abort arrives; B was cleared and must settle stopped.
    stdout.write(
      `${JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'A-done' }],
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

    expect(await admA.submission.settled).toEqual({
      kind: 'completion',
      completion: { status: 'completed', resultText: 'A-done' },
    });
    expect(await admB.submission.settled).toEqual({ kind: 'stopped' });
    rpc.closeForStop();
  });

  it('settles failed with finalError when auto_retry_end reports exhausted retries', async () => {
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
      })}\n${JSON.stringify({ type: 'agent_start' })}\n${JSON.stringify({
        type: 'auto_retry_end',
        success: false,
        attempt: 3,
        finalError: 'Rate limit exhausted',
      })}\n${JSON.stringify({ type: 'agent_settled', aborted: false })}\n`,
    );
    const admA = await pA;
    if (admA.status !== 'submitted') {
      throw new Error('expected submitted');
    }
    const settled = await admA.submission.settled;
    expect(settled.kind).toBe('completion');
    if (settled.kind === 'completion') {
      expect(settled.completion.status).toBe('failed');
      if (settled.completion.status === 'failed') {
        expect(settled.completion.error.message).toBe('Rate limit exhausted');
      }
    }
    rpc.closeForStop();
  });
});

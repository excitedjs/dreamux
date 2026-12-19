import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { DreamuxLogger } from '@excitedjs/dreamux-types';
import { ActivityError } from '@excitedjs/dreamux-utils';

import { readUnagentRecentActivity } from '../src/activity-reader.js';
import { defaultUnagentConfig } from '../src/config.js';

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
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function writeSessionLog(
  dataDir: string,
  sessionId: string,
  lines: unknown[],
): Promise<string> {
  const dir = join(dataDir, 'sessions', sessionId);
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'events.jsonl');
  await writeFile(
    file,
    `${lines.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
    'utf8',
  );
  return file;
}

describe('readUnagentRecentActivity', () => {
  it('projects assistant messages and paired tool calls while hiding private reasoning', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'dreamux-ua-act-'));
    tempDirs.push(dataDir);
    const sid = 'sess-abc';
    const file = await writeSessionLog(dataDir, sid, [
      { formatVersion: 1, sessionId: sid, createdAt: 1700000000000 },
      {
        seq: 1,
        at: 1700000001000,
        sessionId: sid,
        type: 'session/created',
        profile: 'default',
        cwd: dataDir,
      },
      {
        seq: 2,
        at: 1700000002000,
        sessionId: sid,
        type: 'model/message',
        turnId: 't1',
        step: 1,
        partial: false,
        message: {
          text: '',
          reasoning: 'PRIVATE_THINKING_ONLY',
          toolCalls: [],
        },
      },
      {
        seq: 3,
        at: 1700000003000,
        sessionId: sid,
        type: 'tool/requested',
        turnId: 't1',
        callId: 'c1',
        name: 'read_file',
        args: { path: 'a.txt' },
      },
      {
        seq: 4,
        at: 1700000004000,
        sessionId: sid,
        type: 'tool/result',
        callId: 'c1',
        result: { status: 'ok', output: 'hello' },
      },
      {
        seq: 5,
        at: 1700000005000,
        sessionId: sid,
        type: 'tool/requested',
        turnId: 't1',
        callId: 'c2',
        name: 'shell',
        args: { command: 'false' },
      },
      {
        seq: 6,
        at: 1700000006000,
        sessionId: sid,
        type: 'tool/result',
        callId: 'c2',
        result: { status: 'error', code: 'failed', message: 'boom' },
      },
      {
        seq: 7,
        at: 1700000007000,
        sessionId: sid,
        type: 'model/message',
        turnId: 't1',
        step: 2,
        partial: false,
        message: {
          text: 'All done.',
          reasoning: 'NEVER_EXPOSE_THIS',
          toolCalls: [],
        },
      },
    ]);

    const config = { ...defaultUnagentConfig(), data_dir: dataDir };
    const page1 = await readUnagentRecentActivity(
      { sessionId: sid, limit: 2, includeTools: true },
      { config, cwd: dataDir, logger: silentLogger },
    );
    expect(page1.transcriptPath).toBe(await realpath(file));
    expect(page1.records).toEqual([
      {
        kind: 'tool',
        name: 'shell',
        status: 'failed',
        occurredAt: new Date(1700000005000).toISOString(),
        turnId: 't1',
      },
      {
        kind: 'assistant_message',
        text: 'All done.',
        occurredAt: new Date(1700000007000).toISOString(),
        turnId: 't1',
      },
    ]);
    expect(page1.nextCursor).toBeDefined();
    expect(JSON.stringify(page1)).not.toContain('PRIVATE_THINKING');
    expect(JSON.stringify(page1)).not.toContain('NEVER_EXPOSE');

    const page2 = await readUnagentRecentActivity(
      {
        sessionId: sid,
        limit: 2,
        includeTools: true,
        cursor: page1.nextCursor!,
      },
      { config, cwd: dataDir, logger: silentLogger },
    );
    expect(page2.records).toEqual([
      {
        kind: 'tool',
        name: 'read_file',
        status: 'completed',
        occurredAt: new Date(1700000003000).toISOString(),
        turnId: 't1',
      },
    ]);
    expect(page2.nextCursor).toBeUndefined();

    // Cursor query mismatch when toggling includeTools.
    await expect(
      readUnagentRecentActivity(
        {
          sessionId: sid,
          limit: 2,
          includeTools: false,
          cursor: page1.nextCursor!,
        },
        { config, cwd: dataDir, logger: silentLogger },
      ),
    ).rejects.toThrow(ActivityError);
  });

  it('rejects session header mismatch and missing files', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'dreamux-ua-err-'));
    tempDirs.push(dataDir);
    const config = { ...defaultUnagentConfig(), data_dir: dataDir };

    await expect(
      readUnagentRecentActivity(
        { sessionId: 'missing-id' },
        { config, cwd: dataDir, logger: silentLogger },
      ),
    ).rejects.toThrow(ActivityError);

    await writeSessionLog(dataDir, 'sess-wrong', [
      { formatVersion: 1, sessionId: 'other-id', createdAt: 1700000000000 },
    ]);
    await expect(
      readUnagentRecentActivity(
        { sessionId: 'sess-wrong' },
        { config, cwd: dataDir, logger: silentLogger },
      ),
    ).rejects.toThrow(ActivityError);
  });

  it('reads cold activity cleanly when data_dir traverses a symlink', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'dreamux-ua-sym-'));
    tempDirs.push(parent);
    const realDataDir = join(parent, 'real-data');
    const linkDataDir = join(parent, 'link-data');
    const sid = 'sess-sym';
    const file = await writeSessionLog(realDataDir, sid, [
      { formatVersion: 1, sessionId: sid, createdAt: 1700000000000 },
      {
        seq: 1,
        at: 1700000001000,
        sessionId: sid,
        type: 'model/message',
        turnId: 't1',
        step: 1,
        partial: false,
        message: { text: 'Via symlink', toolCalls: [] },
      },
    ]);
    await symlink(realDataDir, linkDataDir, 'dir');

    const config = { ...defaultUnagentConfig(), data_dir: linkDataDir };
    const page = await readUnagentRecentActivity(
      { sessionId: sid },
      { config, cwd: parent, logger: silentLogger },
    );
    expect(page.transcriptPath).toBe(await realpath(file));
    expect(page.records).toEqual([
      {
        kind: 'assistant_message',
        text: 'Via symlink',
        occurredAt: new Date(1700000001000).toISOString(),
        turnId: 't1',
      },
    ]);
  });

  it('preserves tool outcomes across cursor boundaries for parallel tool calls', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'dreamux-ua-par-'));
    tempDirs.push(dataDir);
    const sid = 'sess-par';
    await writeSessionLog(dataDir, sid, [
      { formatVersion: 1, sessionId: sid, createdAt: 1700000000000 },
      {
        seq: 1,
        at: 1700000001000,
        sessionId: sid,
        type: 'tool/requested',
        turnId: 't1',
        callId: 'c1',
        name: 'read_file',
        args: { path: 'a.txt' },
      },
      {
        seq: 2,
        at: 1700000002000,
        sessionId: sid,
        type: 'tool/requested',
        turnId: 't1',
        callId: 'c2',
        name: 'shell',
        args: { command: 'ls' },
      },
      {
        seq: 3,
        at: 1700000003000,
        sessionId: sid,
        type: 'tool/result',
        callId: 'c1',
        result: { status: 'ok', output: 'done' },
      },
      {
        seq: 4,
        at: 1700000004000,
        sessionId: sid,
        type: 'tool/result',
        callId: 'c2',
        result: { status: 'error', code: 'failed', message: 'denied' },
      },
    ]);

    const config = { ...defaultUnagentConfig(), data_dir: dataDir };
    const page1 = await readUnagentRecentActivity(
      { sessionId: sid, limit: 1, includeTools: true },
      { config, cwd: dataDir, logger: silentLogger },
    );
    expect(page1.records).toEqual([
      {
        kind: 'tool',
        name: 'shell',
        status: 'failed',
        occurredAt: new Date(1700000002000).toISOString(),
        turnId: 't1',
      },
    ]);
    expect(page1.nextCursor).toBeDefined();

    const page2 = await readUnagentRecentActivity(
      {
        sessionId: sid,
        limit: 1,
        includeTools: true,
        cursor: page1.nextCursor!,
      },
      { config, cwd: dataDir, logger: silentLogger },
    );
    expect(page2.records).toEqual([
      {
        kind: 'tool',
        name: 'read_file',
        status: 'completed',
        occurredAt: new Date(1700000001000).toISOString(),
        turnId: 't1',
      },
    ]);
  });
});

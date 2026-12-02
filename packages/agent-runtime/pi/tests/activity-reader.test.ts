import {
  appendFile,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  AgentActivityReadContext,
  DreamuxLogger,
} from '@excitedjs/dreamux-types';

import { readPiRecentActivity } from '../src/activity-reader.js';
import { defaultPiConfig, type PiConfig } from '../src/config.js';
import { encodePiCwd } from '../src/paths.js';

const tempDirs: string[] = [];

const silentLogger: DreamuxLogger = {
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function setupSession(lines: string[], sessionId = 'sess-reader-1') {
  const root = await mkdtemp(join(tmpdir(), 'dreamux-pi-activity-'));
  tempDirs.push(root);
  const cwd = join(root, 'repo');
  const agentDir = join(root, 'agent');
  await mkdir(cwd, { recursive: true });
  const sessionDir = join(
    agentDir,
    'sessions',
    encodePiCwd(await realpath(cwd)),
  );
  await mkdir(sessionDir, { recursive: true });
  const filePath = join(
    sessionDir,
    `2026-12-01T00-00-00-000Z_${sessionId}.jsonl`,
  );
  await writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
  const context: AgentActivityReadContext<PiConfig> = {
    config: {
      ...defaultPiConfig(),
      extra_env: { PI_CODING_AGENT_DIR: agentDir },
    },
    cwd,
    logger: silentLogger,
  };
  return { root, cwd, sessionDir, filePath, context };
}

function headerLine(id: string, cwd: string): string {
  return JSON.stringify({
    type: 'session',
    version: 3,
    id,
    timestamp: '2026-12-01T00:00:00.000Z',
    cwd,
  });
}

describe('readPiRecentActivity', () => {
  it('follows the active tree branch, skips abandoned branches, supports includeTools and pagination while growing', async () => {
    const id = 'sess-tree';
    const { filePath, context } = await setupSession(
      [
        headerLine(id, '/tmp/placeholder'),
        JSON.stringify({
          type: 'message',
          id: 'e1',
          parentId: null,
          timestamp: '2026-12-01T00:00:01.000Z',
          message: { role: 'user', content: 'start', timestamp: 1 },
        }),
        JSON.stringify({
          type: 'message',
          id: 'e2',
          parentId: 'e1',
          timestamp: '2026-12-01T00:00:02.000Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Checking files' },
              { type: 'toolCall', id: 'tc1', name: 'read', arguments: {} },
            ],
            timestamp: 2,
          },
        }),
        // Abandoned branch child of e1 (must NOT appear once e3->e4 is active leaf)
        JSON.stringify({
          type: 'message',
          id: 'abandoned',
          parentId: 'e1',
          timestamp: '2026-12-01T00:00:02.500Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'ABANDONED BRANCH' }],
            timestamp: 2500,
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'e3',
          parentId: 'e2',
          timestamp: '2026-12-01T00:00:03.000Z',
          message: {
            role: 'toolResult',
            toolCallId: 'tc1',
            toolName: 'read',
            content: [{ type: 'text', text: 'ok' }],
            isError: false,
            timestamp: 3,
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'e4',
          parentId: 'e3',
          timestamp: '2026-12-01T00:00:04.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'All good' }],
            timestamp: 4,
          },
        }),
      ],
      id,
    );

    const page1 = await readPiRecentActivity(
      { sessionId: id, limit: 2, includeTools: true },
      context,
    );
    expect(page1.transcriptPath).toBe(await realpath(filePath));
    expect(page1.truncated).toBe(false);
    expect(page1.records).toEqual([
      {
        kind: 'tool',
        name: 'read',
        status: 'completed',
        occurredAt: '2026-12-01T00:00:03.000Z',
      },
      {
        kind: 'assistant_message',
        text: 'All good',
        occurredAt: '2026-12-01T00:00:04.000Z',
      },
    ]);
    expect(page1.nextCursor).toBeDefined();

    // Append new entries (plus an incomplete trailing partial JSON line) while paging older records.
    await appendFile(
      filePath,
      `${JSON.stringify({
        type: 'message',
        id: 'e5',
        parentId: 'e4',
        timestamp: '2026-12-01T00:00:05.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Later turn' }],
          timestamp: 5,
        },
      })}\n{"type":"message","partial`,
      'utf8',
    );

    const page2 = await readPiRecentActivity(
      {
        sessionId: id,
        limit: 10,
        includeTools: true,
        cursor: page1.nextCursor!,
      },
      context,
    );
    expect(page2.records).toEqual([
      {
        kind: 'assistant_message',
        text: 'Checking files',
        occurredAt: '2026-12-01T00:00:02.000Z',
      },
      {
        kind: 'tool',
        name: 'read',
        status: 'started',
        occurredAt: '2026-12-01T00:00:02.000Z',
      },
    ]);
    expect(page2.nextCursor).toBeUndefined();

    // includeTools: false omits tool rows and rejects cursor minted for includeTools: true.
    const noTools = await readPiRecentActivity(
      { sessionId: id, includeTools: false },
      context,
    );
    expect(noTools.records.map((r) => r.kind)).toEqual([
      'assistant_message',
      'assistant_message',
      'assistant_message',
    ]);
    await expect(
      readPiRecentActivity(
        { sessionId: id, includeTools: false, cursor: page1.nextCursor! },
        context,
      ),
    ).rejects.toMatchObject({
      name: 'AgentActivityError',
      reason: 'cursor_invalid',
    });
  });

  it('anchors cursor pagination to the paged branch even after a later branch switch (B8)', async () => {
    const id = 'sess-branch-stable';
    const { filePath, context } = await setupSession(
      [
        headerLine(id, '/tmp/placeholder'),
        JSON.stringify({
          type: 'message',
          id: 'A',
          parentId: null,
          timestamp: '2026-12-01T00:00:01.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'msg-A' }],
            timestamp: 1,
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'B',
          parentId: 'A',
          timestamp: '2026-12-01T00:00:02.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'msg-B' }],
            timestamp: 2,
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'C',
          parentId: 'B',
          timestamp: '2026-12-01T00:00:03.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'msg-C' }],
            timestamp: 3,
          },
        }),
      ],
      id,
    );

    const page1 = await readPiRecentActivity(
      { sessionId: id, limit: 1 },
      context,
    );
    expect(page1.records).toEqual([
      {
        kind: 'assistant_message',
        text: 'msg-C',
        occurredAt: '2026-12-01T00:00:03.000Z',
      },
    ]);
    expect(page1.nextCursor).toBeDefined();

    // Switch branches after page 1 by appending D branched directly off A.
    await appendFile(
      filePath,
      `${JSON.stringify({
        type: 'message',
        id: 'D',
        parentId: 'A',
        timestamp: '2026-12-01T00:00:04.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'msg-D' }],
          timestamp: 4,
        },
      })}\n`,
      'utf8',
    );

    // Paging from C's cursor must walk C -> B -> A and NOT lose B.
    const page2 = await readPiRecentActivity(
      { sessionId: id, limit: 5, cursor: page1.nextCursor! },
      context,
    );
    expect(
      page2.records.map((r) => (r.kind === 'assistant_message' ? r.text : '')),
    ).toEqual(['msg-A', 'msg-B']);
    expect(page2.nextCursor).toBeUndefined();
  });

  it('preserves newest records when exceeding the 20,000-record scan cap (B8)', async () => {
    const id = 'sess-large';
    const lines: string[] = [headerLine(id, '/tmp/placeholder')];
    for (let i = 0; i < 20_003; i += 1) {
      lines.push(
        JSON.stringify({
          type: 'message',
          id: `e${i}`,
          parentId: i === 0 ? null : `e${i - 1}`,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: `m-${i}` }],
            timestamp: i,
          },
        }),
      );
    }
    const { context } = await setupSession(lines, id);

    const latest = await readPiRecentActivity(
      { sessionId: id, limit: 1 },
      context,
    );
    expect(latest.truncated).toBe(true);
    expect(latest.records).toHaveLength(1);
    expect(latest.records[0]).toMatchObject({
      kind: 'assistant_message',
      text: 'm-20002',
    });
    expect(latest.nextCursor).toBeDefined();
  });

  it('reports neutral AgentActivityError reasons for missing sessions, .jsonl directories, and invalid cursors', async () => {
    const { sessionDir, context } = await setupSession(
      [headerLine('sess-err', '/tmp/x')],
      'sess-err',
    );
    // Directory ending in .jsonl must not leak EISDIR.
    await mkdir(join(sessionDir, '2026-12-01_dir.jsonl'), { recursive: true });

    await expect(
      readPiRecentActivity({ sessionId: 'no-such-session' }, context),
    ).rejects.toMatchObject({
      name: 'AgentActivityError',
      reason: 'session_unavailable',
    });

    await expect(
      readPiRecentActivity(
        { sessionId: 'sess-err', cursor: 'not-valid-base64-json' },
        context,
      ),
    ).rejects.toMatchObject({
      name: 'AgentActivityError',
      reason: 'cursor_invalid',
    });
  });

  it('does not emit truncated or an empty nextCursor when active branch reaches a parentId:null root after >20,000 abandoned entries (R2-N3)', async () => {
    const id = 'sess-new-root';
    const lines: string[] = [headerLine(id, '/tmp/placeholder')];
    for (let i = 0; i < 20_001; i += 1) {
      lines.push(
        JSON.stringify({
          type: 'message',
          id: `old-${i}`,
          parentId: i === 0 ? null : `old-${i - 1}`,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: `old-${i}` }],
            timestamp: i,
          },
        }),
      );
    }
    lines.push(
      JSON.stringify({
        type: 'message',
        id: 'fresh-root',
        parentId: null,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'only-new-root' }],
          timestamp: 999_999,
        },
      }),
    );
    const { context } = await setupSession(lines, id);

    const page = await readPiRecentActivity(
      { sessionId: id, limit: 5 },
      context,
    );
    expect(page.records).toHaveLength(1);
    expect(page.records[0]).toMatchObject({
      kind: 'assistant_message',
      text: 'only-new-root',
    });
    expect(page.truncated).toBe(false);
    expect(page.nextCursor).toBeUndefined();
  });

  it('ignores out-of-range numeric timestamps and maps post-open EIO to ActivityError unreadable (R2-N2)', async () => {
    const id = 'sess-r2n2';
    const { filePath, context } = await setupSession(
      [
        headerLine(id, '/tmp/placeholder'),
        JSON.stringify({
          type: 'message',
          id: 'bad-ts',
          parentId: null,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'survived-bad-ts' }],
            timestamp: 1e20,
          },
        }),
      ],
      id,
    );

    const ok = await readPiRecentActivity({ sessionId: id }, context);
    expect(ok.records).toEqual([
      { kind: 'assistant_message', text: 'survived-bad-ts' },
    ]);

    // Inject EIO on FileHandle.read after openActivityFile succeeds.
    const probe = await open(filePath, 'r');
    const handleProto = Object.getPrototypeOf(probe) as {
      read: (...args: unknown[]) => Promise<unknown>;
    };
    await probe.close();
    const originalRead = handleProto.read;
    let calls = 0;
    vi.spyOn(handleProto, 'read').mockImplementation(async function (
      this: unknown,
      ...args: unknown[]
    ) {
      calls += 1;
      // Call #1 is discovery header probe; fail once the reader opens the file.
      if (calls >= 2) {
        const eio = new Error('simulated EIO') as NodeJS.ErrnoException;
        eio.code = 'EIO';
        throw eio;
      }
      return originalRead.apply(this, args);
    });

    await expect(
      readPiRecentActivity({ sessionId: id }, context),
    ).rejects.toMatchObject({
      name: 'AgentActivityError',
      reason: 'session_unavailable',
      message: 'Pi activity is unreadable',
    });
  });

  it('reads sessions stored under project-local .pi/settings.json sessionDir (R2-B5)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dreamux-pi-proj-act-'));
    tempDirs.push(root);
    const cwd = join(root, 'repo');
    const agentDir = join(root, 'agent');
    const globalDir = join(root, 'global-sessions');
    const projectDir = join(root, 'project-sessions');
    await mkdir(join(cwd, '.pi'), { recursive: true });
    await mkdir(agentDir, { recursive: true });
    await mkdir(globalDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      join(agentDir, 'settings.json'),
      JSON.stringify({ sessionDir: globalDir }),
      'utf8',
    );
    await writeFile(
      join(cwd, '.pi', 'settings.json'),
      JSON.stringify({ sessionDir: projectDir }),
      'utf8',
    );
    const id = 'sess-proj-dir';
    await writeFile(
      join(projectDir, `2026-12-01T00-00-00-000Z_${id}.jsonl`),
      `${[
        headerLine(id, cwd),
        JSON.stringify({
          type: 'message',
          id: 'p1',
          parentId: null,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'from-project-settings' }],
            timestamp: 1,
          },
        }),
      ].join('\n')}\n`,
      'utf8',
    );
    const page = await readPiRecentActivity(
      { sessionId: id },
      {
        config: {
          ...defaultPiConfig(),
          extra_env: { PI_CODING_AGENT_DIR: agentDir },
        },
        cwd,
        logger: silentLogger,
      },
    );
    expect(page.records).toMatchObject([
      { kind: 'assistant_message', text: 'from-project-settings' },
    ]);
  });

  it('does not report truncated or emit an empty nextCursor when a small fully-read file has a missing parent due to corruption (R3-N2)', async () => {
    const id = 'sess-corrupt-parent';
    const { context } = await setupSession(
      [
        headerLine(id, '/tmp/placeholder'),
        '{corrupt json line',
        JSON.stringify({
          type: 'message',
          id: 'e3',
          parentId: 'missing-e2',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'leaf-after-corrupt' }],
            timestamp: 3,
          },
        }),
      ],
      id,
    );
    const page = await readPiRecentActivity(
      { sessionId: id, limit: 5 },
      context,
    );
    expect(page.records).toMatchObject([
      { kind: 'assistant_message', text: 'leaf-after-corrupt' },
    ]);
    expect(page.truncated).toBe(false);
    expect(page.nextCursor).toBeUndefined();
  });

  it('continues paging past the 20,000-record window when an active branch ancestor lies outside the initial window', async () => {
    const id = 'sess-distant-ancestor';
    const lines: string[] = [
      headerLine(id, '/tmp/placeholder'),
      JSON.stringify({
        type: 'message',
        id: 'root-A',
        parentId: null,
        timestamp: '2026-12-01T00:00:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'ancestor-A' }],
          timestamp: 1,
        },
      }),
    ];
    for (let i = 0; i < 20_005; i += 1) {
      lines.push(
        JSON.stringify({
          type: 'message',
          id: `ab-${i}`,
          parentId: i === 0 ? 'root-A' : `ab-${i - 1}`,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: `abandoned-${i}` }],
            timestamp: 10 + i,
          },
        }),
      );
    }
    lines.push(
      JSON.stringify({
        type: 'message',
        id: 'leaf-B',
        parentId: 'root-A',
        timestamp: '2026-12-01T01:00:00.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'leaf-B' }],
          timestamp: 999_999,
        },
      }),
    );
    const { context } = await setupSession(lines, id);

    const page1 = await readPiRecentActivity(
      { sessionId: id, limit: 5 },
      context,
    );
    expect(page1.records).toMatchObject([
      { kind: 'assistant_message', text: 'leaf-B' },
    ]);
    expect(page1.truncated).toBe(true);
    expect(page1.nextCursor).toBeDefined();

    const page2 = await readPiRecentActivity(
      { sessionId: id, limit: 5, cursor: page1.nextCursor! },
      context,
    );
    expect(page2.records).toMatchObject([
      { kind: 'assistant_message', text: 'ancestor-A' },
    ]);
    expect(page2.truncated).toBe(false);
    expect(page2.nextCursor).toBeUndefined();
  });

  it('does not drop a complete line starting exactly on the 8 MiB tail-window boundary', async () => {
    const id = 'sess-8mib-boundary';
    const eightMiB = 8 * 1024 * 1024;
    const prefix = `${headerLine(id, '/tmp/placeholder')}\n`;
    const boundaryLine = `${JSON.stringify({
      type: 'message',
      id: 'boundary-entry',
      parentId: null,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'exact-boundary' }],
        timestamp: 1,
      },
    })}\n`;
    const tailPrefix =
      '{"type":"message","id":"tail-entry","parentId":"boundary-entry","message":{"role":"assistant","content":[{"type":"text","text":"';
    const tailSuffix = '"}],"timestamp":2}}\n';
    const fillerLen =
      eightMiB -
      Buffer.byteLength(boundaryLine, 'utf8') -
      Buffer.byteLength(tailPrefix, 'utf8') -
      Buffer.byteLength(tailSuffix, 'utf8');
    expect(fillerLen).toBeGreaterThan(0);
    const tailLine = `${tailPrefix}${'x'.repeat(fillerLen)}${tailSuffix}`;
    expect(
      Buffer.byteLength(boundaryLine, 'utf8') +
        Buffer.byteLength(tailLine, 'utf8'),
    ).toBe(eightMiB);

    const root = await mkdtemp(join(tmpdir(), 'dreamux-pi-boundary-'));
    tempDirs.push(root);
    const cwd = join(root, 'repo');
    const agentDir = join(root, 'agent');
    await mkdir(cwd, { recursive: true });
    const sessionDir = join(
      agentDir,
      'sessions',
      encodePiCwd(await realpath(cwd)),
    );
    await mkdir(sessionDir, { recursive: true });
    const filePath = join(sessionDir, `2026-12-01T00-00-00-000Z_${id}.jsonl`);
    await writeFile(filePath, `${prefix}${boundaryLine}${tailLine}`, 'utf8');

    const page = await readPiRecentActivity(
      { sessionId: id, limit: 10 },
      {
        config: {
          ...defaultPiConfig(),
          extra_env: { PI_CODING_AGENT_DIR: agentDir },
        },
        cwd,
        logger: silentLogger,
      },
    );
    expect(
      page.records.map((r) =>
        r.kind === 'assistant_message' ? r.text.slice(0, 14) : '',
      ),
    ).toEqual(['exact-boundary', 'xxxxxxxxxxxxxx']);
  });
});

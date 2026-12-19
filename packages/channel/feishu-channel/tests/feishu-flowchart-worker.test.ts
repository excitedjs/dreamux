/** Real compiled flowchart worker integration tests (Pele + resvg-js). */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DreamuxLogger, JsonValue } from '@excitedjs/dreamux-types';
import {
  createFeishuTransport,
  type FeishuTransportOptions,
} from '@excitedjs/feishu-transport';
import { createFeishuBot } from '../src/bot.js';
import { FeishuChannelSession } from '../src/session/session.js';
import { createFeishuSessionMcp } from '../src/tools/session-mcp.js';
import { createFakeFeishuBot } from './helpers/fake-feishu-bot.js';

vi.mock('../src/bot.js', () => ({ createFeishuBot: vi.fn() }));

// Allow the production 10s worker deadline plus runner font-scan overhead.
const REAL_WORKER_TIMEOUT_MS = 20_000;

const log: DreamuxLogger = {
  info() {},
  error() {},
  warn() {},
  debug() {},
  trace() {},
  child: () => log,
};

const held: Array<{ root: string; session: FeishuChannelSession }> = [];
afterEach(async () => {
  for (const { root, session } of held.splice(0)) {
    await session.close();
    await rm(root, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

async function fixture(
  cardMode: 'interactive' | 'post',
  imageKeys: string[] = [],
) {
  const root = await mkdtemp(join(tmpdir(), 'feishu-flowchart-worker-'));
  const imagePath = join(root, 'shot.png');
  await writeFile(imagePath, Buffer.from([0, 17, 255]));
  const warnings: Array<Record<string, unknown>> = [];
  const fixtureLog: DreamuxLogger = {
    ...log,
    warn(obj) {
      if (obj && typeof obj === 'object') {
        warnings.push(obj as Record<string, unknown>);
      }
    },
    child: () => fixtureLog,
  };
  const image = vi.fn(async (_input: unknown) => ({
    image_key: imageKeys.shift() ?? 'img_uploaded',
  }));
  const request = vi.fn(async (_input: unknown) => ({
    code: 0,
    data: {
      message_id: 'sent-1',
      chat_id: 'actual-chat',
      thread_id: 'actual-topic',
    },
  }));
  const transport = createFeishuTransport(
    { appId: 'app', appSecret: 'fake' },
    {
      client: {
        request,
        im: { v1: { image: { create: image } } },
      } as unknown as NonNullable<FeishuTransportOptions['client']>,
    },
  );
  vi.mocked(createFeishuBot).mockReturnValueOnce({
    ...createFakeFeishuBot(),
    send: transport.send,
    sendCard: transport.sendCard,
    sendFile: transport.sendFile,
    uploadImage: transport.uploadImage,
    uploadFile: transport.uploadFile,
  });
  const session = new FeishuChannelSession({
    dispatcherId: 'disp',
    channelId: 'primary',
    appId: 'app',
    appSecret: 'fake',
    stateDir: root,
    attachmentCacheDir: root,
    log: fixtureLog,
    cardMode,
  });
  held.push({ root, session });
  await session.initialize({
    invoke: { invoke: async () => null },
    events: { subscribe: () => ({ unsubscribe() {} }) },
  });
  const mcp = createFeishuSessionMcp(
    session.tools,
    session.extensions,
    session.lifecycle,
    fixtureLog,
  );
  const reply = (args: Record<string, JsonValue>) =>
    mcp.invoke(
      { name: 'reply', arguments: args },
      {
        dispatcher_id: 'disp',
        channel_id: 'primary',
        caller: {
          kind: 'team_leader',
          team_name: 'team',
          leader_name: 'leader',
        },
      },
    );
  return { reply, image, request, imagePath, warnings };
}

describe('compiled flowchart worker integration', () => {
  it(
    'renders real LR/TD PNGs with identical bytes for repeated charts and preserves invalid/empty/oversized fences in interactive replies',
    async () => {
      const f = await fixture('interactive', [
        'img_lr_1',
        'img_td',
        'img_lr_2',
      ]);
      const decision = [
        '```mermaid',
        'flowchart LR',
        '  A["开始 var(--_fg)"]-->B{通过?}',
        '  B --> |是| C[完成]',
        '  B -->|否| D[重试]',
        '```',
      ].join('\n');
      const down =
        '~~~mermaid\n---\ntitle: Deploy\n---\n%% leading comment\n\n  %% second comment\ngraph TD\nA-->B\n~~~';
      const invalid = '```mermaid\ngraph TD\nA[invalid\n```';
      const empty = '```mermaid\ngraph LR\n%% No nodes\n```';
      const chain = Array.from({ length: 60 }, (_, i) => 'x' + i).join('-->');
      const oversized = '```mermaid\nflowchart LR\n' + chain + '\n```';
      const body = [decision, invalid, down, empty, oversized, decision].join(
        '\n\n',
      );

      const result = await f.reply({ chat_id: 'chat', text: body });
      expect(result).toMatchObject({ ok: true });
      expect(f.warnings.filter((w) => w['reason'] !== 'render-null')).toEqual(
        [],
      );
      expect(f.warnings).toContainEqual(
        expect.objectContaining({ reason: 'render-null', diagram_count: 3 }),
      );
      expect(f.image).toHaveBeenCalledTimes(3);

      const pngs = f.image.mock.calls.map(
        ([call]) => (call as { data: { image: Buffer } }).data.image,
      );
      for (const png of pngs) {
        expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      }
      // LR diagram is wider than tall at HiDPI raster density; TD diagram is taller than wide.
      const lrWidth = pngs[0]!.readUInt32BE(16);
      const lrHeight = pngs[0]!.readUInt32BE(20);
      const tdWidth = pngs[1]!.readUInt32BE(16);
      const tdHeight = pngs[1]!.readUInt32BE(20);
      expect(lrWidth).toBeGreaterThan(lrHeight);
      expect(lrWidth).toBeGreaterThanOrEqual(1400);
      expect(lrWidth).toBeLessThanOrEqual(4096);
      expect(lrWidth * lrHeight).toBeLessThanOrEqual(8_000_000);
      expect(tdWidth).toBeLessThan(tdHeight);
      expect(tdHeight).toBeGreaterThanOrEqual(500);
      expect(tdHeight).toBeLessThanOrEqual(4096);
      // Repeated identical diagram shares one rasterization inside the batch.
      expect(pngs[2]).toEqual(pngs[0]);

      const expected = [
        '![Flowchart](img_lr_1)',
        invalid,
        '![Flowchart](img_td)',
        empty,
        oversized,
        '![Flowchart](img_lr_2)',
      ].join('\n\n');
      expect(f.request.mock.calls[0]![0]).toMatchObject({
        data: {
          msg_type: 'interactive',
          content: JSON.stringify({
            schema: '2.0',
            config: { update_multi: true, width_mode: 'fill' },
            body: { elements: [{ tag: 'markdown', content: expected }] },
          }),
        },
      });
    },
    REAL_WORKER_TIMEOUT_MS,
  );

  it(
    'renders a crisp HiDPI PNG for a small 3-node flowchart with oversized comment source alongside a local image in post replies',
    async () => {
      const f = await fixture('post', ['img_chart', 'img_shot']);
      const body = [
        '```mermaid',
        'flowchart LR',
        '%% ' + 'x'.repeat(30_000),
        '  A[安装 alpha] --> B[重启服务] --> C[健康检查通过]',
        '```',
        '',
        `![shot](${f.imagePath})`,
      ].join('\n');
      const result = await f.reply({ chat_id: 'chat', text: body });
      expect(result).toMatchObject({ ok: true });
      expect(f.warnings).toEqual([]);
      expect(f.image).toHaveBeenCalledTimes(2);
      const uploaded = f.image.mock.calls.map(
        ([call]) => (call as { data: { image: Buffer } }).data.image,
      );
      const chartPng = uploaded[0]!;
      expect(chartPng.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      const width = chartPng.readUInt32BE(16);
      const height = chartPng.readUInt32BE(20);
      // Small 3-node flowchart (~476x84 SVG) rasterizes at 4x (~1904x336) for
      // crisp Retina/HiDPI display inside fill-width Feishu cards while staying compact.
      expect(width).toBeGreaterThanOrEqual(1600);
      expect(width).toBeLessThanOrEqual(4096);
      expect(height).toBeGreaterThanOrEqual(300);
      expect(width * height).toBeLessThanOrEqual(8_000_000);
      expect(chartPng.length).toBeLessThan(100_000);
      expect(uploaded[1]).toEqual(await readFile(f.imagePath));
      expect(f.request.mock.calls[0]![0]).toMatchObject({
        data: {
          msg_type: 'post',
          content: JSON.stringify({
            zh_cn: {
              content: [
                [
                  {
                    tag: 'md',
                    text: '![Flowchart](img_chart)\n\n![shot](img_shot)',
                  },
                ],
              ],
            },
          }),
        },
      });
    },
    REAL_WORKER_TIMEOUT_MS,
  );
});

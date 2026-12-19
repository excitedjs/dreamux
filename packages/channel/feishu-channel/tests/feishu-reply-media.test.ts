/** Real tool/session/outbound/transport with SDK IO and chart rasterization stubbed. */
import { EventEmitter } from 'node:events';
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
import { replyDef } from '../src/tools/messaging-tools.js';
import { CHANNEL_SENDER } from '../src/outbound/index.js';
import { createFakeFeishuBot } from './helpers/fake-feishu-bot.js';
vi.mock('../src/bot.js', () => ({ createFeishuBot: vi.fn() }));
vi.mock('node:worker_threads', () => ({
  Worker: vi.fn(function (
    _url: unknown,
    opts: { workerData: readonly string[] },
  ) {
    const instance = Object.assign(new EventEmitter(), { terminate: vi.fn() });
    const images = opts.workerData.map((source) =>
      /invalid|No nodes|x59/.test(source)
        ? null
        : Buffer.from(`png:${source.length}`),
    );
    setImmediate(() => instance.emit('message', images));
    return instance;
  }),
}));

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
  cardMode: 'interactive' | 'post' = 'interactive',
  imageKeys: string[] = [],
) {
  const root = await mkdtemp(join(tmpdir(), 'feishu-reply-media-'));
  const imagePath = join(root, 'shot.png');
  const videoPath = join(root, 'video.mp4');
  const archivePath = join(root, 'bundle.zip');
  await writeFile(imagePath, Buffer.from([0, 17, 255]));
  await writeFile(videoPath, Buffer.from('MP4 bytes'));
  await writeFile(archivePath, Buffer.from('ZIP bytes'));
  const events: string[] = [];
  const image = vi.fn(async (_input: unknown) => {
    events.push('upload:image');
    return { image_key: imageKeys.shift() ?? 'img_uploaded' };
  });
  const file = vi.fn(async (input: unknown) => {
    const { data } = input as { data: { file_name: string } };
    events.push(`upload:${data.file_name}`);
    return { file_key: `file_${data.file_name}` };
  });
  let serial = 0;
  const request = vi.fn(async (input: unknown): Promise<unknown> => {
    const { data } = input as { data: { msg_type: string; content: string } };
    events.push(`send:${data.msg_type}`);
    return {
      code: 0,
      data: {
        message_id: `sent-${++serial}`,
        chat_id: 'actual-chat',
        thread_id: 'actual-topic',
      },
    };
  });
  const transport = createFeishuTransport(
    { appId: 'app', appSecret: 'fake' },
    {
      client: {
        request,
        im: { v1: { image: { create: image }, file: { create: file } } },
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
    log,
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
    log,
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
  return {
    root,
    session,
    reply,
    request,
    image,
    file,
    events,
    imagePath,
    videoPath,
    archivePath,
  };
}

it('documents optional non-image artifacts and inline local images without an image argument', () => {
  const schema = replyDef.inputSchema as {
    properties: Record<string, unknown>;
    required: string[];
  };
  expect(schema.properties['artifacts']).toMatchObject({
    type: 'array',
    items: { type: 'string', minLength: 1, pattern: expect.any(String) },
  });
  expect(schema.properties).not.toHaveProperty('image');
  expect(schema.required).toEqual(['chat_id', 'text']);
  expect(replyDef.description).toContain('![alt](/absolute/path)');
  expect(schema.properties['text']).toMatchObject({
    description: expect.stringContaining('fenced mermaid'),
  });
  expect(
    replyDef.parse({ chat_id: 'chat', text: 'text', artifacts: [] }),
  ).toEqual({ chatId: 'chat', text: 'text', artifacts: [] });
});

it.each([
  ['/tmp/archive.zip', true],
  ['/', true],
  ['C:/exports/archive.zip', process.platform === 'win32'],
  [String.raw`C:\exports\archive.zip`, process.platform === 'win32'],
  [String.raw`\\server\share\archive.zip`, process.platform === 'win32'],
  [String.raw`\exports\archive.zip`, process.platform === 'win32'],
  ['C:archive.zip', false],
  ['archive.zip', false],
  ['https://example.test/archive.zip', false],
  ['file:///tmp/archive.zip', false],
  ['//example.test/archive.zip', false],
] as const)(
  'advertises and parses the same native artifact path boundary: %s',
  (path, accepted) => {
    const schema = replyDef.inputSchema as {
      properties: { artifacts: { items: { pattern: string } } };
    };
    // Exercise the advertised JSON Schema pattern, not just the direct parser
    // used by the channel fixture below. The production MCP SDK enforces it.
    // Go/RE2 consumers such as agy reject Perl lookaheads at toolbox build.
    expect(schema.properties.artifacts.items.pattern).not.toContain('(?!');
    expect(
      new RegExp(schema.properties.artifacts.items.pattern).test(path),
    ).toBe(accepted);
    const args = { chat_id: 'chat', text: 'text', artifacts: [path] };
    if (accepted) {
      expect(replyDef.parse(args)).toEqual({
        chatId: 'chat',
        text: 'text',
        artifacts: [path],
      });
    } else {
      expect(() => replyDef.parse(args)).toThrow('local absolute paths');
    }
  },
);

it.each([
  null,
  'a.zip',
  [null],
  [''],
  ['  '],
  ['a.zip'],
  ['C:a.zip'],
  ['https://example.test/a.zip'],
  ['file:///tmp/a.zip'],
  ['//example.test/a.zip'],
])('refuses invalid artifacts %s before any send', async (artifacts) => {
  const f = await fixture();
  const result = await f.reply({ chat_id: 'chat', text: 'text', artifacts });
  expect(result).toMatchObject({
    ok: false,
    message: expect.stringContaining('artifacts'),
  });
  expect(f.events).toEqual([]);
});

const decision = [
  '```mermaid',
  'flowchart LR',
  '  A[开始]-->B{通过?}',
  '  B --> |是| C[完成]',
  '  B -->|否| D[重试]',
  '```',
].join('\n');

it('preserves literal, empty and oversized examples between repeated diagrams across split cards', async () => {
  const f = await fixture('interactive', ['img_first', 'img_second']);
  const literal = '````markdown\n' + decision + '\n````';
  const empty = '```mermaid\ngraph LR\n%% No nodes\n```';
  const chain = Array.from({ length: 60 }, (_, i) => 'x' + i).join('-->');
  const large = '```mermaid\nflowchart LR\n' + chain + '\n```';
  const table = '| a | b |\n|---|---|\n| 1 | 2 |';
  const middle = [literal, empty, large, table, '段落\n'.repeat(4000)];
  const text = [decision, ...middle, decision].join('\n\n');
  const result = await f.reply({ chat_id: 'chat', text });
  expect(result).toMatchObject({ ok: true });
  expect(f.image).toHaveBeenCalledTimes(2);
  expect(f.request.mock.calls.length).toBeGreaterThan(1);
  const bodies = f.request.mock.calls.map(([call]) => {
    const { data } = call as { data: { content: string } };
    const card = JSON.parse(data.content);
    expect(card.config).toEqual({ update_multi: true, width_mode: 'fill' });
    return card.body.elements[0].content;
  });
  expect(bodies.join('')).toBe(
    ['![Flowchart](img_first)', ...middle, '![Flowchart](img_second)'].join(
      '\n\n',
    ),
  );
});

describe.each(['interactive', 'post'] as const)('reply media (%s)', (mode) => {
  it('replaces only actual flowcharts before sizing the reply and sending files', async () => {
    const f = await fixture(mode, ['img_left', 'img_down']);
    const failed = '```mermaid\ngraph TD\nA[invalid\n```';
    const before = '<at user_id="ou_example">Example</at>';
    const body = [
      before,
      decision,
      failed,
      '~~~mermaid\n%% example\n\n  %% another comment\ngraph TD\nA-->B\n~~~',
      '![shot](' + f.imagePath + ')',
    ]
      .join('\n\n')
      .replaceAll('\n', '\r\n');
    const result = await f.reply({
      chat_id: 'chat',
      message_id: 'source',
      text: body,
      artifacts: [f.archivePath],
    });
    expect(result).toMatchObject({
      ok: true,
      value: { message_ids: ['sent-1', 'sent-2'] },
    });
    expect(f.events).toEqual([
      'upload:image',
      'upload:image',
      'upload:image',
      'upload:bundle.zip',
      `send:${mode}`,
      'send:file',
    ]);
    const images = f.image.mock.calls.map(
      ([call]) => (call as { data: { image: Buffer } }).data.image,
    );
    expect(images[2]).toEqual(await readFile(f.imagePath));
    const expected = [
      before,
      '![Flowchart](img_left)',
      failed,
      '![Flowchart](img_down)',
      '![shot](img_uploaded)',
    ]
      .join('\n\n')
      .replaceAll('\n', '\r\n');
    expect(f.request.mock.calls[0]![0]).toMatchObject({
      url: '/open-apis/im/v1/messages/source/reply',
      data: {
        msg_type: mode,
        content: JSON.stringify(
          mode === 'post'
            ? { zh_cn: { content: [[{ tag: 'md', text: expected }]] } }
            : {
                schema: '2.0',
                config: { update_multi: true, width_mode: 'fill' },
                body: { elements: [{ tag: 'markdown', content: expected }] },
              },
        ),
      },
    });
  });

  it('keeps a diagram upload failure visible and sends nothing', async () => {
    const f = await fixture(mode);
    f.image.mockRejectedValueOnce(new Error('image denied'));
    expect(await f.reply({ chat_id: 'chat', text: decision })).toMatchObject({
      ok: false,
      message: expect.stringContaining('image denied'),
    });
    expect(f.request).not.toHaveBeenCalled();
  });

  it('measures the image reference rather than splitting an oversized diagram source', async () => {
    const f = await fixture(mode);
    const source = decision.replace(
      'flowchart LR',
      'flowchart LR\n%% ' + 'x'.repeat(30_000),
    );
    await f.reply({ chat_id: 'chat', text: source });
    expect(f.events).toEqual(['upload:image', `send:${mode}`]);
    const request = f.request.mock.calls[0]![0] as {
      data: { content: string };
    };
    expect(request.data.content).toContain('![Flowchart](img_uploaded)');
  });

  it('keeps neighbors of rendered charts intact and uploads only authored images', async () => {
    const f = await fixture(mode, ['img_a', 'img_b', 'img_c', 'img_shot']);
    const chart = (edge: string) => '```mermaid\ngraph TD\n' + edge + '\n```';
    const table = '| a | b |\n|---|---|\n| 1 | 2 |';
    const tabExample = '\t\n    ![example](/synthetic/tab.png)';
    const directExample = '    ![example](/synthetic/direct.png)';
    const definition = `[s]: <${f.imagePath}>`;
    // Every neighbor is adjacent to a fence except the single empty line
    // between the second and third charts. The tab-only line is not empty.
    const body = [
      table,
      chart('A-->B'),
      tabExample + '\n',
      '![shot][s]',
      chart('C-->D') + '\n',
      chart('E-->F'),
      definition,
      directExample,
    ]
      .join('\n')
      .replaceAll('\n', '\r\n');
    const result = await f.reply({ chat_id: 'chat', text: body });
    expect(result).toMatchObject({
      ok: true,
      value: { message_ids: ['sent-1'] },
    });
    expect(f.events).toEqual([
      'upload:image',
      'upload:image',
      'upload:image',
      'upload:image',
      `send:${mode}`,
    ]);
    expect(
      (f.image.mock.calls[3]![0] as { data: { image: Buffer } }).data.image,
    ).toEqual(await readFile(f.imagePath));
    const expected = [
      table,
      '',
      '![Flowchart](img_a)',
      '',
      tabExample,
      '',
      '![shot](img_shot)',
      '',
      '![Flowchart](img_b)',
      '',
      '![Flowchart](img_c)',
      '',
      definition,
      directExample,
    ]
      .join('\n')
      .replaceAll('\n', '\r\n');
    const content = JSON.parse(
      (f.request.mock.calls[0]![0] as { data: { content: string } }).data
        .content,
    );
    expect(
      mode === 'post'
        ? content.zh_cn.content[0][0].text
        : content.body.elements[0].content,
    ).toBe(expected);
  });

  it('keeps a real flowchart and local image disjoint when a definition title duplicates the chart', async () => {
    const f = await fixture(mode, ['img_graph', 'img_local']);
    const img = `![shot](<${f.imagePath}>)`;
    const chart = '```mermaid\ngraph TD\nA-->B\n%% ' + img + '\n```';
    const def = '[doc]: https://example.org "caption\n' + chart + '\n"';
    const body = [def, chart, img].join('\n\n');
    expect(await f.reply({ chat_id: 'chat', text: body })).toMatchObject({
      ok: true,
    });
    expect(f.events).toEqual(['upload:image', 'upload:image', `send:${mode}`]);
    expect(
      (f.image.mock.calls[1]![0] as { data: { image: Buffer } }).data.image,
    ).toEqual(await readFile(f.imagePath));
    const expected = [
      def,
      '![Flowchart](img_graph)',
      '![shot](<img_local>)',
    ].join('\n\n');
    const content = JSON.parse(
      (f.request.mock.calls[0]![0] as { data: { content: string } }).data
        .content,
    );
    expect(
      mode === 'post'
        ? content.zh_cn.content[0][0].text
        : content.body.elements[0].content,
    ).toBe(expected);
  });

  it('never renders a fence exposed by expanding a reference image title', async () => {
    const f = await fixture(mode);
    const text =
      '![shot][r]\n\n[r]: <' + f.imagePath + '> "caption\n' + decision + '\n"';
    expect(await f.reply({ chat_id: 'chat', text })).toMatchObject({
      ok: true,
    });
    expect(f.events).toEqual(['upload:image', 'send:' + mode]);
    expect(
      (f.image.mock.calls[0]![0] as { data: { image: Buffer } }).data.image,
    ).toEqual(await readFile(f.imagePath));
  });

  it.each([undefined, 'source'])(
    'uploads exact bytes before create/reply, then text and ordered native files (%s)',
    async (messageId) => {
      const f = await fixture(mode);
      const body = `![alt](${f.imagePath} "title") <at user_id="ou_example">Example</at>`;
      const result = await f.reply({
        chat_id: 'chat',
        text: body,
        artifacts: [f.videoPath, f.archivePath],
        ...(messageId ? { message_id: messageId } : {}),
      });
      expect(result).toMatchObject({
        ok: true,
        value: { message_ids: ['sent-1', 'sent-2', 'sent-3'] },
      });
      expect(f.events).toEqual([
        'upload:image',
        'upload:video.mp4',
        'upload:bundle.zip',
        `send:${mode}`,
        'send:file',
        'send:file',
      ]);
      expect(f.image).toHaveBeenCalledWith({
        data: { image_type: 'message', image: await readFile(f.imagePath) },
      });
      expect(f.file).toHaveBeenNthCalledWith(1, {
        data: {
          file_name: 'video.mp4',
          file_type: 'stream',
          file: await readFile(f.videoPath),
        },
      });
      expect(f.file).toHaveBeenNthCalledWith(2, {
        data: {
          file_name: 'bundle.zip',
          file_type: 'stream',
          file: await readFile(f.archivePath),
        },
      });
      const calls = f.request.mock.calls.map(
        ([input]) =>
          input as {
            url: string;
            data: { content: string; receive_id?: string };
          },
      );
      for (const call of calls) {
        expect(call.url).toBe(
          messageId
            ? '/open-apis/im/v1/messages/source/reply'
            : '/open-apis/im/v1/messages',
        );
        expect(call.data.receive_id).toBe(messageId ? undefined : 'chat');
      }
      const rewritten =
        '![alt](img_uploaded "title") <at user_id="ou_example">Example</at>';
      expect(JSON.parse(calls[0]!.data.content)).toEqual(
        mode === 'post'
          ? { zh_cn: { content: [[{ tag: 'md', text: rewritten }]] } }
          : {
              schema: '2.0',
              config: { update_multi: true, width_mode: 'fill' },
              body: { elements: [{ tag: 'markdown', content: rewritten }] },
            },
      );
      expect(JSON.parse(calls[1]!.data.content)).toEqual({
        file_key: 'file_video.mp4',
      });
      expect(JSON.parse(calls[2]!.data.content)).toEqual({
        file_key: 'file_bundle.zip',
      });
    },
  );
  it('resolves a collaboration-space topic once for text and all files', async () => {
    const f = await fixture(mode);
    const registered = await f.session.routing.bindSpace({
      spaceName: 'space',
      containerChatId: 'chat',
      display: null,
      leaderAgentRuntime: 'codex',
      identity: null,
      repo: null,
    });
    await f.session.routing.bind({
      target: { kind: 'topic', chatId: 'chat', threadId: 'topic' },
      teamName: 'team',
      display: null,
      rootMessageId: 'topic-root',
      spaceId: registered.space_id,
    });
    const space = vi.spyOn(f.session.routing, 'spaceForContainer');
    const topics = vi.spyOn(f.session.routing, 'topicBindingsFor');
    await f.reply({
      chat_id: 'chat',
      text: 'text',
      artifacts: [f.videoPath, f.archivePath],
    });
    expect(space).toHaveBeenCalledTimes(1);
    expect(topics).toHaveBeenCalledTimes(1);
    for (const [call] of f.request.mock.calls)
      expect(call).toMatchObject({
        url: '/open-apis/im/v1/messages/topic-root/reply',
      });
  });
  it('splits rewritten Markdown first, then files, preserving aggregate receipts', async () => {
    const f = await fixture(mode);
    const result = await f.reply({
      chat_id: 'chat',
      text: `![alt](${f.imagePath})\n\n${'汉'.repeat(30_000)}`,
      artifacts: [f.archivePath],
    });
    expect(result).toMatchObject({
      ok: true,
      value: {
        message_ids: [
          'sent-1',
          'sent-2',
          'sent-3',
          'sent-4',
          'sent-5',
          'sent-6',
        ],
      },
    });
    expect(f.events.slice(0, 2)).toEqual(['upload:image', 'upload:bundle.zip']);
    expect(f.events.at(-1)).toBe('send:file');
    expect(
      f.events.slice(2, -1).every((event) => event === `send:${mode}`),
    ).toBe(true);
  });
  it.each(['image-read', 'image-upload', 'artifact-read', 'artifact-upload'])(
    'sends nothing on %s failure and reports the path',
    async (failure) => {
      const f = await fixture(mode);
      // This is a native absolute drive path on Windows, not a POSIX-only fixture.
      const missing = join(f.root, 'missing');
      if (failure === 'image-upload')
        f.image.mockRejectedValueOnce(new Error('image denied'));
      if (failure === 'artifact-upload')
        f.file.mockRejectedValueOnce(new Error('file denied'));
      const path =
        failure === 'image-read' || failure === 'artifact-read'
          ? missing
          : failure === 'image-upload'
            ? f.imagePath
            : f.videoPath;
      const result = await f.reply({
        chat_id: 'chat',
        text: `![alt](${failure === 'image-read' ? missing : f.imagePath})`,
        artifacts: [failure === 'artifact-read' ? missing : f.videoPath],
      });
      expect(result).toMatchObject({
        ok: false,
        message: expect.stringContaining(path),
      });
      expect(f.request).not.toHaveBeenCalled();
      if (failure === 'image-read') {
        expect(f.image).not.toHaveBeenCalled();
        expect(f.file).not.toHaveBeenCalled();
      }
    },
  );
  it('stops after a later file failure and reports earlier text/file ids and failed artifact', async () => {
    const f = await fixture(mode);
    f.request
      .mockResolvedValueOnce({
        code: 0,
        data: { message_id: 'text-id', chat_id: 'chat' },
      })
      .mockResolvedValueOnce({
        code: 0,
        data: { message_id: 'video-id', chat_id: 'chat' },
      })
      .mockResolvedValueOnce({
        code: 230028,
        msg: 'denied',
        error: { log_id: 'log_example' },
      });
    const result = await f.reply({
      chat_id: 'chat',
      text: 'text',
      artifacts: [f.videoPath, f.archivePath, f.videoPath],
    });
    expect(result).toMatchObject({
      ok: false,
      message: expect.stringContaining(f.archivePath),
    });
    if (!result.ok) {
      expect(result.message).toContain('text-id, video-id');
      expect(result.message).toContain('code 230028');
      expect(result.message).toContain('log_id=log_example');
    }
    expect(f.request).toHaveBeenCalledTimes(3);
  });
  it.each([undefined, 'source'])(
    'settles text partial failure with all receipts and platform detail (%s)',
    async (messageId) => {
      const f = await fixture(mode);
      const platform = Object.assign(
        new Error('Request failed with status code 400'),
        {
          response: {
            status: 400,
            data: {
              code: 230028,
              msg: 'denied',
              error: { log_id: 'log_example' },
            },
          },
        },
      );
      f.request
        .mockResolvedValueOnce({
          code: 0,
          data: { message_id: 'chunk-1', chat_id: 'chat' },
        })
        .mockResolvedValueOnce({
          code: 0,
          data: { message_id: 'chunk-2', chat_id: 'chat' },
        })
        .mockRejectedValueOnce(platform);
      const result = await f.reply({
        chat_id: 'chat',
        text: 'x'.repeat(90_000),
        artifacts: [f.videoPath],
        ...(messageId ? { message_id: messageId } : {}),
      });
      expect(result).toEqual({
        ok: false,
        message: `Feishu text send failed: Feishu message.${messageId ? 'reply' : 'create'} failed (HTTP 400, code 230028, log_id=log_example): denied; already sent message_ids: chunk-1, chunk-2`,
      });
      expect(f.events).toEqual(['upload:video.mp4']);
      expect(f.request).toHaveBeenCalledTimes(3);
      for (const [call] of f.request.mock.calls)
        expect(call).toMatchObject({ data: { msg_type: mode } });
    },
  );
  it('keeps zero-receipt errors thrown even when their prose resembles a partial error', async () => {
    const f = await fixture(mode);
    const failure = new Error(
      'upstream failure; already sent message_ids: unverified',
    );
    f.request.mockRejectedValueOnce(failure);
    await expect(f.reply({ chat_id: 'chat', text: 'text' })).rejects.toBe(
      failure,
    );
    expect(f.request).toHaveBeenCalledTimes(1);
  });
});

it('channel-authored notices remain interactive on a post-configured session', async () => {
  const f = await fixture('post');
  await f.session.tools.outbound.sendText({
    chatId: 'chat',
    text: decision,
    sender: CHANNEL_SENDER,
  });
  expect(f.events).toEqual(['send:interactive']);
  expect(f.request.mock.calls[0]![0]).toMatchObject({
    data: {
      content: JSON.stringify({
        schema: '2.0',
        config: { update_multi: true },
        body: { elements: [{ tag: 'markdown', content: decision }] },
      }),
    },
  });
});

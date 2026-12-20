import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyMarkdownEdits,
  scanMarkdownMedia,
} from '@excitedjs/feishu-transport';
import {
  flowchartEdits,
  type FlowchartFallbackInfo,
} from '../src/outbound/flowcharts.js';

const diagram = '```mermaid\nflowchart LR\nA-->B\n```';
const worker = vi.hoisted(() => vi.fn());
vi.mock('node:worker_threads', () => ({ Worker: worker }));

afterEach(() => {
  vi.useRealTimers();
  worker.mockReset();
});

async function inlineFlowcharts(
  body: string,
  upload: (png: Buffer) => Promise<string>,
  onFallback?: (info: FlowchartFallbackInfo) => void,
) {
  const { fences } = scanMarkdownMedia(body);
  return applyMarkdownEdits(
    body,
    await flowchartEdits(body, fences, upload, onFallback),
  );
}

describe('flowchart source preservation', () => {
  it.each([
    'hello',
    '`flowchart LR`',
    '```text\nA --> B\n```',
    '````markdown\n' + diagram + '\n````',
    diagram.replaceAll(/^/gm, '> '),
    '- example\n\n' + diagram.replaceAll(/^/gm, '  '),
    '```mermaid\nsequenceDiagram\nA->>B: hello\n```',
    '```mermaid\n---\ntitle: Seq\n---\nsequenceDiagram\nA->>B: hello\n```',
    '```mermaid\n%% flowchart example\nsequenceDiagram\nA->>B: hello\n```',
    diagram.slice(0, -3),
    diagram + '\t',
    '`' + diagram,
    diagram.replace('mermaid', 'mermaid-extra'),
    '[doc]: https://example.org "caption\n' + diagram + '\n"',
  ])('leaves %s alone without starting a renderer', async (source) => {
    const upload = vi.fn();
    expect(await inlineFlowcharts(source, upload)).toBe(source);
    expect(worker).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it('keeps the original message if the worker cannot load the renderer', async () => {
    const upload = vi.fn();
    const fallbacks: FlowchartFallbackInfo[] = [];
    worker.mockImplementationOnce(() => {
      throw new Error('worker unavailable');
    });
    const body = ['before', diagram, 'after'].join('\r\n');
    expect(
      await inlineFlowcharts(body, upload, (info) => fallbacks.push(info)),
    ).toBe(body);
    expect(worker).toHaveBeenCalledOnce();
    expect(upload).not.toHaveBeenCalled();
    expect(fallbacks).toEqual([{ reason: 'worker-error', count: 1 }]);
  });

  it('keeps the original message and terminates on an async worker error', async () => {
    const upload = vi.fn();
    const fallbacks: FlowchartFallbackInfo[] = [];
    const terminate = vi.fn();
    worker.mockImplementationOnce(() => {
      const instance = Object.assign(new EventEmitter(), { terminate });
      setImmediate(() =>
        instance.emit('error', new Error('native load failed')),
      );
      return instance;
    });
    expect(
      await inlineFlowcharts(diagram, upload, (info) => fallbacks.push(info)),
    ).toBe(diagram);
    expect(terminate).toHaveBeenCalledOnce();
    expect(upload).not.toHaveBeenCalled();
    expect(fallbacks).toEqual([{ reason: 'worker-error', count: 1 }]);
  });

  it('keeps the original message and terminates when the worker exceeds its deadline', async () => {
    const upload = vi.fn();
    const fallbacks: FlowchartFallbackInfo[] = [];
    const terminate = vi.fn();
    let workerStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      workerStarted = resolve;
    });
    worker.mockImplementationOnce(() => {
      vi.useFakeTimers();
      workerStarted();
      return Object.assign(new EventEmitter(), { terminate });
    });
    const pending = inlineFlowcharts(diagram, upload, (info) =>
      fallbacks.push(info),
    );
    await started;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pending).toBe(diagram);
    expect(terminate).toHaveBeenCalledOnce();
    expect(upload).not.toHaveBeenCalled();
    expect(fallbacks).toEqual([{ reason: 'deadline', count: 1 }]);
  });

  it('recognizes YAML frontmatter flowcharts and reports per-block render-null fallbacks', async () => {
    const frontmatter = [
      '```mermaid',
      '---',
      'title: Deploy',
      '---',
      'flowchart TD',
      '  A --> B',
      '```',
    ].join('\n');
    const upload = vi.fn(async () => 'img_fm');
    const fallbacks: FlowchartFallbackInfo[] = [];
    worker.mockImplementationOnce(() => {
      const instance = Object.assign(new EventEmitter(), {
        terminate: vi.fn(),
      });
      setImmediate(() => instance.emit('message', [Buffer.from('png'), null]));
      return instance;
    });
    expect(
      await inlineFlowcharts(frontmatter + '\n\n' + diagram, upload, (info) =>
        fallbacks.push(info),
      ),
    ).toBe('![Flowchart](img_fm)\n\n' + diagram);
    expect(upload).toHaveBeenCalledOnce();
    expect(fallbacks).toEqual([{ reason: 'render-null', count: 1 }]);
  });

  it('keeps malformed mermaid YAML frontmatter as source and continues the reply', async () => {
    const broken = '```mermaid\n---\nconfig: [\n---\ngraph TD\nA-->B\n```';
    const upload = vi.fn(async () => 'img_ok');
    const fallbacks: FlowchartFallbackInfo[] = [];

    expect(
      await inlineFlowcharts(broken, upload, (info) => fallbacks.push(info)),
    ).toBe(broken);
    expect(worker).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(fallbacks).toEqual([{ reason: 'render-null', count: 1 }]);

    fallbacks.length = 0;
    mockRender(1);
    expect(
      await inlineFlowcharts(broken + '\n\n' + diagram, upload, (info) =>
        fallbacks.push(info),
      ),
    ).toBe(broken + '\n\n![Flowchart](img_ok)');
    expect(worker).toHaveBeenCalledOnce();
    expect(upload).toHaveBeenCalledOnce();
    expect(fallbacks).toEqual([{ reason: 'render-null', count: 1 }]);
  });

  it('matches mermaid info strings by their first word per CommonMark', async () => {
    const titled = diagram.replace('mermaid', 'mermaid title=deploy');
    const upload = vi.fn(async () => 'img_titled');
    mockRender(1);
    expect(await inlineFlowcharts(titled, upload)).toBe(
      '![Flowchart](img_titled)',
    );
    expect(worker).toHaveBeenCalledOnce();
    expect(upload).toHaveBeenCalledOnce();
  });

  it('selects the real fence even when a definition title contains an identical copy', async () => {
    const definition =
      '[doc]: https://example.org "caption\n' + diagram + '\n"';
    const upload = vi.fn(async () => 'img_real');
    mockRender(1);
    expect(await inlineFlowcharts(definition + '\n\n' + diagram, upload)).toBe(
      definition + '\n\n![Flowchart](img_real)',
    );
    expect(upload).toHaveBeenCalledOnce();
  });

  it('adds one gap between adjacent charts and preserves neighboring code and line endings', async () => {
    const example = '    ![example](/synthetic/code.png)';
    const source =
      '> quote\r\n' + diagram + '   \n' + diagram + '\r\n' + example;
    const upload = vi.fn(async () => 'img_key');
    mockRender(2);
    expect(await inlineFlowcharts(source, upload)).toBe(
      '> quote\r\n\r\n![Flowchart](img_key)\n\n![Flowchart](img_key)\r\n\r\n' +
        example,
    );
    expect(upload).toHaveBeenCalledTimes(2);
  });
});

function mockRender(count: number) {
  worker.mockImplementationOnce(function () {
    const instance = Object.assign(new EventEmitter(), { terminate: vi.fn() });
    setImmediate(() =>
      instance.emit('message', Array(count).fill(Buffer.from('png'))),
    );
    return instance;
  });
}

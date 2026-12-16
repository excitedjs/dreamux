import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { applyImageEdits, flowchartEdits } from '../src/outbound/flowcharts.js';

const diagram = '```mermaid\nflowchart LR\nA-->B\n```';
const worker = vi.hoisted(() => vi.fn());
vi.mock('node:worker_threads', () => ({ Worker: worker }));

async function inlineFlowcharts(
  body: string,
  upload: (png: Buffer) => Promise<string>,
) {
  return applyImageEdits(body, await flowchartEdits(body, upload));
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
    '```mermaid\n%% flowchart example\nsequenceDiagram\nA->>B: hello\n```',
    diagram.slice(0, -3),
    '`' + diagram,
    diagram.replace('mermaid', 'mermaid example'),
    '[doc]: https://example.org "caption\n' + diagram + '\n"',
  ])('leaves %s alone without starting a renderer', async (source) => {
    const upload = vi.fn();
    expect(await inlineFlowcharts(source, upload)).toBe(source);
    expect(worker).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it('keeps the original message if the worker cannot load the renderer', async () => {
    const upload = vi.fn();
    worker.mockImplementationOnce(() => {
      throw new Error('worker unavailable');
    });
    const body = ['before', diagram, 'after'].join('\r\n');
    expect(await inlineFlowcharts(body, upload)).toBe(body);
    expect(worker).toHaveBeenCalledOnce();
    expect(upload).not.toHaveBeenCalled();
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

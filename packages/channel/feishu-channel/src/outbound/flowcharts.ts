import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import type {
  MarkdownEdit,
  TopLevelFencedBlock,
} from '@excitedjs/feishu-transport';
import { runFeishuBoundedOperation } from '../feishu-bounded-operation.js';

async function renderDiagrams(
  blocks: readonly TopLevelFencedBlock[],
): Promise<(Uint8Array | null)[]> {
  // The worker runs compiled JS in both the daemon and source-based tests.
  const worker = new Worker(
    new URL('../../dist/outbound/flowchart-worker.js', import.meta.url),
    {
      execArgv: [],
      workerData: blocks.map((block) => block.text),
    },
  );
  try {
    // Complex layouts can stall. A reply must still be deliverable as code.
    const [images] = await runFeishuBoundedOperation({
      deadlineAt: Date.now() + 10_000,
      operation: () => once(worker, 'message'),
    });
    return images;
  } finally {
    void worker.terminate();
  }
}

/** Keep failed diagrams as source. Platform upload failures must propagate. */
export async function flowchartEdits(
  body: string,
  fences: readonly TopLevelFencedBlock[],
  upload: (png: Buffer) => Promise<string>,
): Promise<MarkdownEdit[]> {
  const blocks = fences.filter(
    (fence) =>
      fence.lang.toLowerCase() === 'mermaid' &&
      /^\s*(?:%%[^\n]*\n\s*)*(?:flowchart|graph)\b/i.test(fence.text),
  );
  if (!blocks.length) return [];
  let images;
  try {
    images = await renderDiagrams(blocks);
  } catch {
    // The host may lack a matching native binary. Never log parser errors
    // here: they can include private diagram text.
    return [];
  }
  const edits: MarkdownEdit[] = [];
  let previousEnd = 0;
  for (const [i, block] of blocks.entries()) {
    const png = images[i];
    if (!png) continue;
    const key = await upload(Buffer.from(png));
    // A Markdown image is a paragraph. An empty line separates it from
    // tables and indented code (a tab-only line can continue a paragraph).
    // The previous image already supplied the gap for consecutive diagrams.
    const { start, end } = block;
    const before = body.slice(previousEnd, start);
    const after = body.slice(end);
    const prefix = /[^\r\n](\r\n?|\n)$/.exec(before)?.[1] ?? '';
    const suffix = /^(\r\n?|\n)[^\r\n]/.exec(after)?.[1] ?? '';
    edits.push({
      start,
      end,
      text: prefix + '![Flowchart](' + key + ')' + suffix,
    });
    previousEnd = end;
  }
  return edits;
}

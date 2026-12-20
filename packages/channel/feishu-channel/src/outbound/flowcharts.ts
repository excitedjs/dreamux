import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import type {
  MarkdownEdit,
  TopLevelFencedBlock,
} from '@excitedjs/feishu-transport';
import {
  isFeishuOperationError,
  runFeishuBoundedOperation,
} from '../feishu-bounded-operation.js';

export type FlowchartFallbackReason =
  'deadline' | 'worker-error' | 'render-null';

export interface FlowchartFallbackInfo {
  readonly reason: FlowchartFallbackReason;
  readonly count: number;
}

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
  onFallback?: (info: FlowchartFallbackInfo) => void,
): Promise<MarkdownEdit[]> {
  const mermaidFences = fences.filter(
    (fence) =>
      fence.lang.trim().split(/\s+/, 1)[0]?.toLowerCase() === 'mermaid',
  );
  if (!mermaidFences.length) return [];
  // Reuse Pele's own detector lazily (pure JS, no diagram/rasterizer load) so
  // YAML frontmatter, comments and flowchart aliases match the pinned renderer
  // without spawning a worker for unsupported diagram families.
  let detectType: (text: string) => string | null;
  try {
    ({ detectType } = await import('pele/core'));
  } catch {
    onFallback?.({ reason: 'worker-error', count: mermaidFences.length });
    return [];
  }
  const blocks: TopLevelFencedBlock[] = [];
  let detectErrorCount = 0;
  for (const fence of mermaidFences) {
    try {
      if (detectType(fence.text) === 'flowchart') blocks.push(fence);
    } catch {
      detectErrorCount += 1;
    }
  }
  if (!blocks.length) {
    if (detectErrorCount > 0) {
      onFallback?.({ reason: 'render-null', count: detectErrorCount });
    }
    return [];
  }
  let images;
  try {
    images = await renderDiagrams(blocks);
  } catch (err) {
    // The host may lack a matching native binary or hit the worker deadline.
    // Never log parser errors or diagram text here.
    if (detectErrorCount > 0) {
      onFallback?.({ reason: 'render-null', count: detectErrorCount });
    }
    onFallback?.({
      reason: isFeishuOperationError(err, 'deadline')
        ? 'deadline'
        : 'worker-error',
      count: blocks.length,
    });
    return [];
  }
  const edits: MarkdownEdit[] = [];
  let previousEnd = 0;
  let nullCount = detectErrorCount;
  for (const [i, block] of blocks.entries()) {
    const png = images[i];
    if (!png) {
      nullCount += 1;
      continue;
    }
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
  if (nullCount > 0) {
    onFallback?.({ reason: 'render-null', count: nullCount });
  }
  return edits;
}

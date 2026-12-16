import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { marked, Tokenizer, type Token } from 'marked';
import { runFeishuBoundedOperation } from '../feishu-bounded-operation.js';

interface Diagram {
  start: number;
  end: number;
  source: string;
}

// A reference definition can contain a copy of a fence in its title. marked
// omits definitions from the token list, so searching for token.raw could
// select the copy. Capture the position when marked consumes the fence.
function diagrams(body: string): Diagram[] {
  const source = body.replace(/\r\n?/g, '\n');
  const starts = new Map<Token, number>();
  class PositionedTokenizer extends Tokenizer {
    override fences(rest: string) {
      const token = super.fences(rest);
      if (token) starts.set(token, source.length - rest.length);
      return token;
    }
  }
  const tokens = marked.lexer(source, {
    ...marked.defaults,
    tokenizer: new PositionedTokenizer(),
  });
  const blocks: Diagram[] = [];
  let original = 0;
  let normalized = 0;
  function offset(index: number): number {
    if (source.length === body.length) return index;
    while (normalized < index) {
      if (body.startsWith('\r\n', original)) original++;
      original++;
      normalized++;
    }
    return original;
  }
  // Only top-level tokens have positions in the unstripped source.
  for (const token of tokens) {
    const start = starts.get(token);
    if (
      start === undefined ||
      token.type !== 'code' ||
      token.lang?.toLowerCase() !== 'mermaid' ||
      !/^\s*(?:%%[^\n]*\n\s*)*(?:flowchart|graph)\b/i.test(token.text)
    )
      continue;
    // marked accepts unclosed fences. Include trailing spaces on the
    // closing line in the replacement, leaving the line ending intact.
    const raw = token.raw.replace(/\n+$/, '');
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(raw);
    const close = /\n {0,3}(`{3,}|~{3,})[ \t]*$/.exec(raw);
    if (!open || !close?.[1]?.startsWith(open[1]!)) continue;
    blocks.push({
      start: offset(start),
      end: offset(start + raw.length),
      source: token.text,
    });
  }
  return blocks;
}

async function renderDiagrams(
  blocks: Diagram[],
): Promise<(Uint8Array | null)[]> {
  // The worker runs compiled JS in both the daemon and source-based tests.
  const worker = new Worker(
    new URL('../../dist/outbound/flowchart-worker.js', import.meta.url),
    {
      execArgv: [],
      workerData: blocks.map((block) => block.source),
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

interface ImageEdit {
  start: number;
  end: number;
  text: string;
}

/** Local destinations and rendered fences have disjoint ranges in the original. */
export function applyImageEdits(body: string, edits: ImageEdit[]): string {
  let result = '';
  let cursor = 0;
  for (const { start, end, text } of edits.sort((a, b) => a.start - b.start)) {
    result += body.slice(cursor, start) + text;
    cursor = end;
  }
  return result + body.slice(cursor);
}

/** Keep failed diagrams as source. Platform upload failures must propagate. */
export async function flowchartEdits(
  body: string,
  upload: (png: Buffer) => Promise<string>,
): Promise<ImageEdit[]> {
  if (!/^[ ]{0,3}(?:`{3,}|~{3,})[ \t]*mermaid[ \t]*$/im.test(body)) return [];
  const blocks = diagrams(body);
  if (!blocks.length) return [];
  let images;
  try {
    images = await renderDiagrams(blocks);
  } catch {
    // The host may lack a matching native binary. Never log parser errors
    // here: they can include private diagram text.
    return [];
  }
  const edits: ImageEdit[] = [];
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

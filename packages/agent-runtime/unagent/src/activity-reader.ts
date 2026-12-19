import { Buffer } from 'node:buffer';

import type {
  AgentActivityPage,
  AgentActivityQuery,
  AgentActivityReadContext,
  AgentActivityRecord,
} from '@excitedjs/dreamux-types';
import {
  ActivityError,
  activityQueryFingerprint,
  createScanBudget,
  isScanDigest,
  openActivityFile,
  type OpenedActivityFile,
  readBytesAt,
  scanDigest,
} from '@excitedjs/dreamux-utils';

import { extractUnagentAssistantText } from './activity-live.js';
import type { UnagentConfig } from './config.js';
import {
  resolveUnagentDataDir,
  resolveUnagentSessionFile,
  unagentSpawnEnv,
} from './paths.js';

const MAX_DECODED_BYTES = 8_388_608;
const MAX_NATIVE_RECORDS = 20_000;
const MAX_ELAPSED_MS = 2_000;
const HEADER_PROBE_BYTES = 65_536;
const BOUNDARY_DIGEST_MAX_BYTES = 4_096;
const MAX_CURSOR_LENGTH = 512;

const DEFAULT_RECORD_LIMIT = 50;
const MAX_RECORD_LIMIT = 200;

const UNAGENT_ACTIVITY_FILE_MESSAGES = {
  notFound: 'unAgent activity is unavailable for this session',
  outsideRoot: 'unAgent activity is unavailable for this session',
  notRegularFile: 'unAgent activity source is not a regular file',
  changedWhileOpening: 'unAgent activity source changed while opening',
  unreadable: 'unAgent activity is unreadable',
};

interface UnagentCursor {
  readonly pos: number;
  readonly ord: number;
  readonly bd: string;
}

interface NativeLine {
  readonly start: number;
  readonly boundaryBytes: Buffer;
  readonly entry: Record<string, unknown>;
}

interface PositionedRecord {
  readonly start: number;
  readonly ord: number;
  readonly boundaryBytes: Buffer;
  readonly record: AgentActivityRecord;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_RECORD_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) {
    return DEFAULT_RECORD_LIMIT;
  }
  return Math.min(limit, MAX_RECORD_LIMIT);
}

function boundaryDigest(bytes: Buffer): string {
  return scanDigest(bytes.subarray(0, BOUNDARY_DIGEST_MAX_BYTES));
}

function encodeCursor(
  fingerprint: string,
  pos: number,
  ord: number,
  boundaryBytes: Buffer,
): string {
  return Buffer.from(
    JSON.stringify({
      v: 1,
      fp: fingerprint,
      pos,
      ord,
      bd: boundaryDigest(boundaryBytes),
    }),
    'utf8',
  ).toString('base64url');
}

function decodeCursor(raw: string, fingerprint: string): UnagentCursor {
  if (raw.length === 0 || raw.length > MAX_CURSOR_LENGTH) {
    throw new ActivityError(
      'cursor_invalid',
      'unAgent activity cursor is invalid',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new ActivityError(
      'cursor_invalid',
      'unAgent activity cursor is invalid',
    );
  }
  if (!isRecord(parsed) || parsed['v'] !== 1) {
    throw new ActivityError(
      'cursor_invalid',
      'unAgent activity cursor is invalid',
    );
  }
  const fp = parsed['fp'];
  const pos = parsed['pos'];
  const ord = parsed['ord'];
  const bd = parsed['bd'];
  if (
    typeof fp !== 'string' ||
    typeof pos !== 'number' ||
    !Number.isSafeInteger(pos) ||
    pos < 0 ||
    typeof ord !== 'number' ||
    !Number.isSafeInteger(ord) ||
    ord < 0 ||
    !isScanDigest(bd)
  ) {
    throw new ActivityError(
      'cursor_invalid',
      'unAgent activity cursor is invalid',
    );
  }
  if (fp !== fingerprint) {
    throw new ActivityError(
      'cursor_query_mismatch',
      'unAgent activity cursor does not match this query',
    );
  }
  return { pos, ord, bd };
}

async function validateHeader(
  opened: OpenedActivityFile,
  sessionId: string,
): Promise<void> {
  const probe = await readBytesAt(
    opened.handle,
    0,
    Math.min(opened.size, HEADER_PROBE_BYTES),
  );
  const text = probe.toString('utf8');
  const lines = text.split('\n');
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new ActivityError('invalid', 'unAgent session header is corrupt');
    }
    if (!isRecord(parsed) || typeof parsed['formatVersion'] !== 'number') {
      throw new ActivityError(
        'invalid',
        'unAgent session file is missing a header',
      );
    }
    if (parsed['sessionId'] !== sessionId) {
      throw new ActivityError(
        'session_mismatch',
        'unAgent session file does not match requested session',
      );
    }
    return;
  }
  throw new ActivityError('invalid', 'unAgent session file is empty');
}

async function verifyCursorBoundary(
  opened: OpenedActivityFile,
  cursor: UnagentCursor,
): Promise<number> {
  if (cursor.pos >= opened.size) {
    throw new ActivityError('cursor_stale', 'unAgent activity cursor is stale');
  }
  const sample = await readBytesAt(
    opened.handle,
    cursor.pos,
    Math.min(opened.size - cursor.pos, BOUNDARY_DIGEST_MAX_BYTES + 1),
  );
  const newline = sample.indexOf(0x0a);
  const lineBytes = newline === -1 ? sample : sample.subarray(0, newline);
  const trimmedBytes =
    lineBytes.length > 0 && lineBytes[lineBytes.length - 1] === 0x0d
      ? lineBytes.subarray(0, lineBytes.length - 1)
      : lineBytes;
  if (boundaryDigest(trimmedBytes) !== cursor.bd) {
    throw new ActivityError('cursor_stale', 'unAgent activity cursor is stale');
  }
  if (newline !== -1) {
    return cursor.pos + newline + 1;
  }
  let scanPos = cursor.pos + sample.length;
  const maxEnd = Math.min(opened.size, cursor.pos + MAX_DECODED_BYTES);
  while (scanPos < maxEnd) {
    const chunk = await readBytesAt(
      opened.handle,
      scanPos,
      Math.min(65_536, maxEnd - scanPos),
    );
    if (chunk.length === 0) break;
    const nl = chunk.indexOf(0x0a);
    if (nl !== -1) return scanPos + nl + 1;
    scanPos += chunk.length;
  }
  return scanPos;
}

function parseJsonlTailWindow(
  bytes: Buffer,
  windowStart: number,
  skipFirstPartialLine: boolean,
): { lines: NativeLine[]; boundReached: boolean } {
  const budget = createScanBudget({
    maxEntries: MAX_NATIVE_RECORDS,
    maxElapsedMs: MAX_ELAPSED_MS,
    limitError: () =>
      new ActivityError(
        'scan_unsupported',
        'unAgent activity read exceeded scan budget',
      ),
  });
  let minOffset = 0;
  let boundReached = windowStart > 0;
  if (skipFirstPartialLine) {
    const firstNewline = bytes.indexOf(0x0a);
    if (firstNewline === -1) {
      return { lines: [], boundReached: true };
    }
    minOffset = firstNewline + 1;
  }

  const reversed: NativeLine[] = [];
  let cursorEnd = bytes.length;
  while (cursorEnd > minOffset) {
    let lineEnd = cursorEnd;
    if (bytes[lineEnd - 1] === 0x0a) {
      lineEnd -= 1;
    }
    const prevNewline =
      lineEnd > minOffset ? bytes.lastIndexOf(0x0a, lineEnd - 1) : -1;
    const lineStartInBuf =
      prevNewline >= minOffset ? prevNewline + 1 : minOffset;
    cursorEnd = lineStartInBuf;

    let sliceEnd = lineEnd;
    if (sliceEnd > lineStartInBuf && bytes[sliceEnd - 1] === 0x0d) {
      sliceEnd -= 1;
    }
    const lineBytes = bytes.subarray(lineStartInBuf, sliceEnd);
    if (lineBytes.length === 0) continue;
    const raw = lineBytes.toString('utf8').trim();
    if (raw === '') continue;

    try {
      budget.inspect();
    } catch {
      boundReached = true;
      break;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    reversed.push({
      start: windowStart + lineStartInBuf,
      boundaryBytes: lineBytes,
      entry: parsed,
    });
  }
  reversed.reverse();
  return { lines: reversed, boundReached };
}

function isoTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  return new Date(raw).toISOString();
}

function projectEvents(
  lines: readonly NativeLine[],
  includeTools: boolean,
): PositionedRecord[] {
  const toolOutcomes = new Map<string, 'completed' | 'failed'>();
  if (includeTools) {
    for (const line of lines) {
      if (line.entry['type'] !== 'tool/result') continue;
      const callId = line.entry['callId'];
      const result = line.entry['result'];
      if (typeof callId !== 'string' || !isRecord(result)) continue;
      toolOutcomes.set(
        callId,
        result['status'] === 'ok' ? 'completed' : 'failed',
      );
    }
  }

  const records: PositionedRecord[] = [];
  for (const line of lines) {
    const entry = line.entry;
    const type = entry['type'];
    const occurredAt = isoTimestamp(entry['at']);
    const turnId =
      typeof entry['turnId'] === 'string' && entry['turnId'] !== ''
        ? entry['turnId']
        : undefined;

    if (type === 'model/message' && entry['partial'] !== true) {
      const text = extractUnagentAssistantText(entry['message']);
      if (text === null) continue;
      records.push({
        start: line.start,
        ord: 0,
        boundaryBytes: line.boundaryBytes,
        record: {
          kind: 'assistant_message',
          text,
          ...(occurredAt !== undefined ? { occurredAt } : {}),
          ...(turnId !== undefined ? { turnId } : {}),
        },
      });
      continue;
    }

    if (includeTools && type === 'tool/requested') {
      const name = entry['name'];
      const callId = entry['callId'];
      if (typeof name !== 'string' || typeof callId !== 'string') continue;
      const status = toolOutcomes.get(callId) ?? 'started';
      records.push({
        start: line.start,
        ord: 0,
        boundaryBytes: line.boundaryBytes,
        record: {
          kind: 'tool',
          name,
          status,
          ...(occurredAt !== undefined ? { occurredAt } : {}),
          ...(turnId !== undefined ? { turnId } : {}),
        },
      });
    }
  }
  return records;
}

export async function readUnagentRecentActivity(
  query: AgentActivityQuery,
  context: AgentActivityReadContext<UnagentConfig>,
): Promise<AgentActivityPage> {
  const includeTools = query.includeTools ?? true;
  const limit = resolveLimit(query.limit);
  const fingerprint = activityQueryFingerprint(includeTools);
  const cursor =
    query.cursor !== undefined ? decodeCursor(query.cursor, fingerprint) : null;

  const env = unagentSpawnEnv(context.config.extra_env);
  const dataDir = resolveUnagentDataDir(context.config, env, context.cwd);
  const located = resolveUnagentSessionFile(dataDir, query.sessionId);

  const opened = await openActivityFile(
    located.path,
    [located.root],
    UNAGENT_ACTIVITY_FILE_MESSAGES,
  );
  try {
    await validateHeader(opened, query.sessionId);
    const windowEnd =
      cursor !== null
        ? await verifyCursorBoundary(opened, cursor)
        : opened.size;
    const windowStart = Math.max(0, windowEnd - MAX_DECODED_BYTES);
    const bytes = await readBytesAt(
      opened.handle,
      windowStart,
      windowEnd - windowStart,
    );
    const { lines, boundReached } = parseJsonlTailWindow(
      bytes,
      windowStart,
      windowStart > 0,
    );
    let projected = projectEvents(lines, includeTools);
    if (cursor !== null) {
      projected = projected.filter(
        (item) =>
          item.start < cursor.pos ||
          (item.start === cursor.pos && item.ord < cursor.ord),
      );
    }

    const startIndex = Math.max(0, projected.length - limit);
    const pageItems = projected.slice(startIndex);
    const hasOlderInWindow = startIndex > 0;
    let nextCursor: string | undefined;
    if (hasOlderInWindow && pageItems.length > 0) {
      const oldest = pageItems[0]!;
      nextCursor = encodeCursor(
        fingerprint,
        oldest.start,
        oldest.ord,
        oldest.boundaryBytes,
      );
    }

    return {
      records: pageItems.map((item) => item.record),
      transcriptPath: opened.path,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      truncated: !hasOlderInWindow && boundReached,
    };
  } finally {
    await opened.handle.close();
  }
}

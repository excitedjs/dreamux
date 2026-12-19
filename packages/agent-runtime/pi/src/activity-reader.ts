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
  isScanDigest,
  type JsonlTailLine,
  openActivityFile,
  type OpenedActivityFile,
  readBytesAt,
  readJsonlTailWindow,
  scanDigest,
} from '@excitedjs/dreamux-utils';

import { extractAssistantText } from './activity-live.js';
import type { PiConfig } from './config.js';
import { findPiSessionFile, piSpawnEnv } from './paths.js';

const MAX_DECODED_BYTES = 8_388_608;
const MAX_NATIVE_RECORDS = 20_000;
const MAX_ELAPSED_MS = 2_000;
const HEADER_PROBE_BYTES = 65_536;
const BOUNDARY_DIGEST_MAX_BYTES = 4_096;
const MAX_CURSOR_LENGTH = 512;

const DEFAULT_RECORD_LIMIT = 50;
const MAX_RECORD_LIMIT = 200;

const PI_ACTIVITY_FILE_MESSAGES = {
  notFound: 'Pi activity is unavailable for this session',
  outsideRoot: 'Pi activity is unavailable for this session',
  notRegularFile: 'Pi activity source is not a regular file',
  changedWhileOpening: 'Pi activity source changed while opening',
  unreadable: 'Pi activity is unreadable',
};

interface PiCursor {
  readonly pos: number;
  readonly ord: number;
  readonly bd: string;
  readonly seek?: string;
}

type NativeLine = JsonlTailLine;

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

function encodePiCursor(
  fingerprint: string,
  pos: number,
  ord: number,
  boundaryBytes: Buffer,
  seek?: string,
): string {
  return Buffer.from(
    JSON.stringify({
      v: 1,
      fp: fingerprint,
      pos,
      ord,
      bd: boundaryDigest(boundaryBytes),
      ...(seek !== undefined ? { seek } : {}),
    }),
    'utf8',
  ).toString('base64url');
}

function decodePiCursor(raw: string, fingerprint: string): PiCursor {
  if (raw.length === 0 || raw.length > MAX_CURSOR_LENGTH) {
    throw new ActivityError('cursor_invalid', 'Pi activity cursor is invalid');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new ActivityError('cursor_invalid', 'Pi activity cursor is invalid');
  }
  if (!isRecord(parsed) || parsed['v'] !== 1) {
    throw new ActivityError('cursor_invalid', 'Pi activity cursor is invalid');
  }
  const fp = parsed['fp'];
  const pos = parsed['pos'];
  const ord = parsed['ord'];
  const bd = parsed['bd'];
  const seek = parsed['seek'];
  if (
    typeof fp !== 'string' ||
    typeof pos !== 'number' ||
    !Number.isSafeInteger(pos) ||
    pos < 0 ||
    typeof ord !== 'number' ||
    !Number.isSafeInteger(ord) ||
    ord < 0 ||
    !isScanDigest(bd) ||
    (seek !== undefined &&
      (typeof seek !== 'string' || seek.length === 0 || seek.length > 128))
  ) {
    throw new ActivityError('cursor_invalid', 'Pi activity cursor is invalid');
  }
  if (fp !== fingerprint) {
    throw new ActivityError(
      'cursor_query_mismatch',
      'Pi activity cursor does not match this query',
    );
  }
  return seek !== undefined ? { pos, ord, bd, seek } : { pos, ord, bd };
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
      throw new ActivityError('invalid', 'Pi session header is corrupt');
    }
    if (!isRecord(parsed) || parsed['type'] !== 'session') {
      throw new ActivityError('invalid', 'Pi session file is missing a header');
    }
    if (parsed['id'] !== sessionId) {
      throw new ActivityError(
        'session_mismatch',
        'Pi session file does not match requested session',
      );
    }
    return;
  }
  throw new ActivityError('invalid', 'Pi session file is empty');
}

/**
 * Validate cursor digest at `cursor.pos` and return the byte offset right
 * after that line's terminating newline so the bounded window ends cleanly
 * on the cursor anchor (capturing all of its ancestors in append-only order).
 */
async function verifyCursorBoundary(
  opened: OpenedActivityFile,
  cursor: PiCursor,
): Promise<number> {
  if (cursor.pos >= opened.size) {
    throw new ActivityError('cursor_stale', 'Pi activity cursor is stale');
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
    throw new ActivityError('cursor_stale', 'Pi activity cursor is stale');
  }
  // Continuation cursors seeking an ancestor strictly before the previous
  // window end right at `cursor.pos` (excluding the already-scanned window).
  if (cursor.seek !== undefined) {
    return cursor.pos;
  }
  if (newline !== -1) {
    return cursor.pos + newline + 1;
  }
  // Anchor line exceeded BOUNDARY_DIGEST_MAX_BYTES: locate its terminating LF
  // within MAX_DECODED_BYTES so the whole anchor line fits inside the window.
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

/**
 * Follow Pi's v3 tree (`id` / `parentId`) back to root.
 *
 * When paginating with a cursor, anchor traversal at the cursor's entry (or
 * continuation `seekId`) so a later branch switch or append does not drop
 * ancestors from the branch the caller is paging through.
 */
function selectActiveBranch(
  lines: readonly NativeLine[],
  cursorPos: number | null,
  seekId?: string,
): {
  branch: NativeLine[];
  missingParentId: string | null;
  hasTreeIds: boolean;
} {
  const nonHeaders = lines.filter((line) => line.entry['type'] !== 'session');
  if (nonHeaders.length === 0) {
    return {
      branch: [],
      missingParentId: seekId ?? null,
      hasTreeIds: seekId !== undefined,
    };
  }
  const byId = new Map<string, NativeLine>();
  let latestLeaf: NativeLine | null = null;
  let cursorAnchor: NativeLine | null = null;
  let hasTreeIds = seekId !== undefined;
  for (const line of nonHeaders) {
    const id = line.entry['id'];
    if (typeof id === 'string' && id !== '') {
      hasTreeIds = true;
      byId.set(id, line);
      latestLeaf = line;
    }
    if (cursorPos !== null && line.start === cursorPos) {
      cursorAnchor = line;
    }
  }
  if (!hasTreeIds) {
    return { branch: nonHeaders, missingParentId: null, hasTreeIds: false };
  }
  const startNode =
    seekId !== undefined
      ? (byId.get(seekId) ?? null)
      : cursorPos !== null
        ? cursorAnchor
        : latestLeaf;
  if (startNode === null) {
    return {
      branch: [],
      missingParentId: seekId ?? null,
      hasTreeIds: true,
    };
  }
  const active: NativeLine[] = [];
  const visited = new Set<string>();
  let current: NativeLine | undefined = startNode;
  let missingParentId: string | null = null;
  while (current !== undefined) {
    const id = current.entry['id'];
    if (typeof id === 'string') {
      if (visited.has(id)) break;
      visited.add(id);
    }
    active.push(current);
    const parentId = current.entry['parentId'];
    if (typeof parentId !== 'string' || parentId === '') break;
    const parent = byId.get(parentId);
    if (parent === undefined) {
      missingParentId = parentId;
      break;
    }
    current = parent;
  }
  active.reverse();
  return { branch: active, missingParentId, hasTreeIds: true };
}

function entryOccurredAt(
  entry: Record<string, unknown>,
  message: Record<string, unknown>,
): string | undefined {
  const iso = entry['timestamp'];
  if (typeof iso === 'string' && iso.trim() !== '') return iso;
  const ts = message['timestamp'];
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    const date = new Date(ts);
    if (!Number.isNaN(date.getTime())) {
      return date.toISOString();
    }
  }
  return undefined;
}

function projectActiveBranch(
  lines: readonly NativeLine[],
  includeTools: boolean,
): PositionedRecord[] {
  const out: PositionedRecord[] = [];
  for (const line of lines) {
    if (line.entry['type'] !== 'message') continue;
    const message = line.entry['message'];
    if (!isRecord(message)) continue;
    const role = message['role'];
    const occurredAt = entryOccurredAt(line.entry, message);
    let ord = 0;
    if (role === 'assistant') {
      const text = extractAssistantText(message);
      if (text !== null) {
        out.push({
          start: line.start,
          ord,
          boundaryBytes: line.boundaryBytes,
          record: {
            kind: 'assistant_message',
            text,
            ...(occurredAt !== undefined ? { occurredAt } : {}),
          },
        });
        ord += 1;
      }
      if (includeTools && Array.isArray(message['content'])) {
        for (const block of message['content']) {
          if (
            isRecord(block) &&
            block['type'] === 'toolCall' &&
            typeof block['name'] === 'string' &&
            block['name'] !== ''
          ) {
            out.push({
              start: line.start,
              ord,
              boundaryBytes: line.boundaryBytes,
              record: {
                kind: 'tool',
                name: block['name'],
                status: 'started',
                ...(occurredAt !== undefined ? { occurredAt } : {}),
              },
            });
            ord += 1;
          }
        }
      }
    } else if (role === 'toolResult' && includeTools) {
      const name = message['toolName'];
      if (typeof name === 'string' && name !== '') {
        out.push({
          start: line.start,
          ord,
          boundaryBytes: line.boundaryBytes,
          record: {
            kind: 'tool',
            name,
            status: message['isError'] === true ? 'failed' : 'completed',
            ...(occurredAt !== undefined ? { occurredAt } : {}),
          },
        });
      }
    }
  }
  return out;
}

/**
 * Cold activity reader for persisted Pi v3 JSONL sessions. Works on both
 * actively growing sessions and closed sessions without spawning `pi`.
 */
export async function readPiRecentActivity(
  query: AgentActivityQuery,
  context: AgentActivityReadContext<PiConfig>,
): Promise<AgentActivityPage> {
  const limit = resolveLimit(query.limit);
  const includeTools = query.includeTools ?? true;
  const fingerprint = activityQueryFingerprint(includeTools);
  const cursor =
    query.cursor === undefined
      ? null
      : decodePiCursor(query.cursor, fingerprint);

  const env = piSpawnEnv(context.config.extra_env);
  let located;
  try {
    located = await findPiSessionFile({
      sessionId: query.sessionId,
      cwd: context.cwd,
      env,
      extraArgs: context.config.extra_args,
    });
  } catch (error) {
    if (error instanceof ActivityError) throw error;
    throw new ActivityError(
      'unreadable',
      PI_ACTIVITY_FILE_MESSAGES.unreadable,
      {
        cause: error,
      },
    );
  }
  if (located === null) {
    throw new ActivityError('not_found', PI_ACTIVITY_FILE_MESSAGES.notFound);
  }
  const opened = await openActivityFile(
    located.path,
    [located.root],
    PI_ACTIVITY_FILE_MESSAGES,
  );
  try {
    await validateHeader(opened, query.sessionId);
    const windowEnd =
      cursor !== null
        ? await verifyCursorBoundary(opened, cursor)
        : opened.size;
    const parsed = await readJsonlTailWindow({
      reader: opened.handle,
      windowEnd,
      maxBytes: MAX_DECODED_BYTES,
      maxEntries: MAX_NATIVE_RECORDS,
      maxElapsedMs: MAX_ELAPSED_MS,
      limitError: () =>
        new ActivityError(
          'scan_unsupported',
          'Pi activity read exceeded scan budget',
        ),
    });
    const { branch, missingParentId, hasTreeIds } = selectActiveBranch(
      parsed.lines,
      cursor?.pos ?? null,
      cursor?.seek,
    );
    const projected = projectActiveBranch(branch, includeTools);
    const eligible =
      cursor === null || cursor.seek !== undefined
        ? projected
        : projected.filter(
            (item) =>
              item.start < cursor.pos ||
              (item.start === cursor.pos && item.ord < cursor.ord),
          );
    const page = eligible.slice(-limit);
    const anchor = page[0] ?? null;
    const oldestParsedLine = parsed.lines[0] ?? null;
    const hasOlderInEligible = eligible.length > page.length;
    const hasTruncatedAncestor =
      parsed.boundReached && (hasTreeIds ? missingParentId !== null : true);

    let nextCursor: string | undefined;
    if (hasOlderInEligible && anchor !== null) {
      nextCursor = encodePiCursor(
        fingerprint,
        anchor.start,
        anchor.ord,
        anchor.boundaryBytes,
      );
    } else if (
      hasTruncatedAncestor &&
      oldestParsedLine !== null &&
      (cursor === null || oldestParsedLine.start < cursor.pos)
    ) {
      // Ancestor lies before this bounded window: step strictly backwards from
      // `oldestParsedLine.start` so follow-up pagination always makes progress.
      nextCursor = encodePiCursor(
        fingerprint,
        oldestParsedLine.start,
        0,
        oldestParsedLine.boundaryBytes,
        hasTreeIds ? (missingParentId ?? undefined) : undefined,
      );
    }
    return {
      records: page.map((item) => item.record),
      transcriptPath: opened.path,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      truncated: nextCursor !== undefined && hasTruncatedAncestor,
    };
  } catch (error) {
    if (error instanceof ActivityError) throw error;
    throw new ActivityError(
      'unreadable',
      PI_ACTIVITY_FILE_MESSAGES.unreadable,
      {
        cause: error,
      },
    );
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

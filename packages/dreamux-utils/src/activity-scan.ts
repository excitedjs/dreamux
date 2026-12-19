import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { ActivityError } from './activity-error.js';
import { isAbsolute, relative, resolve, sep } from 'node:path';

/**
 * Neutral scan primitives shared by provider-owned Activity readers. This module
 * holds only mechanism — bounded positional reads, digests, path containment,
 * and a scan budget. It knows nothing about any native history layout, and it
 * owns no record shape: `AgentActivityRecord` is a public contract each provider
 * projects for itself.
 */

export const SCAN_DISCOVERY_MAX_ENTRIES = 20_000;
export const SCAN_DISCOVERY_MAX_ELAPSED_MS = 2_000;

export interface ScanBudget {
  inspect(entries?: number): void;
}

export interface PositionalReader {
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number }>;
}

export function scanDigest(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('base64url');
}

export function isScanDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/**
 * Digest of the query shape a cursor was issued for, so a reader can reject a
 * cursor minted under a different query (e.g. a different `includeTools`)
 * instead of silently reinterpreting its position against the wrong records.
 */
export function activityQueryFingerprint(includeTools: boolean): string {
  return scanDigest(JSON.stringify({ include_tools: includeTools }));
}

export function createScanBudget(input: {
  maxEntries?: number;
  maxElapsedMs?: number;
  now?: () => number;
  limitError: () => Error;
}): ScanBudget {
  const maxEntries = input.maxEntries ?? SCAN_DISCOVERY_MAX_ENTRIES;
  const now = input.now ?? Date.now;
  const deadline =
    now() + (input.maxElapsedMs ?? SCAN_DISCOVERY_MAX_ELAPSED_MS);
  let inspected = 0;
  return {
    inspect(entries = 1): void {
      inspected += entries;
      if (inspected > maxEntries || now() > deadline) {
        throw input.limitError();
      }
    },
  };
}

export async function readBytesAt(
  reader: PositionalReader,
  position: number,
  length: number,
  options: { maxChunkBytes?: number } = {},
): Promise<Buffer> {
  if (
    !Number.isSafeInteger(position) ||
    position < 0 ||
    !Number.isSafeInteger(length) ||
    length < 0
  ) {
    throw new RangeError('positional read requires non-negative integers');
  }
  const maxChunkBytes = options.maxChunkBytes ?? length;
  if (!Number.isSafeInteger(maxChunkBytes) || maxChunkBytes <= 0) {
    if (length === 0) return Buffer.alloc(0);
    throw new RangeError('positional read chunk size must be positive');
  }
  const bytes = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const requested = Math.min(length - offset, maxChunkBytes);
    const read = await reader.read(bytes, offset, requested, position + offset);
    if (
      !Number.isSafeInteger(read.bytesRead) ||
      read.bytesRead < 0 ||
      read.bytesRead > requested
    ) {
      throw new Error('positional reader returned an invalid byte count');
    }
    if (read.bytesRead === 0) break;
    offset += read.bytesRead;
  }
  return bytes.subarray(0, offset);
}

export function isPathWithin(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return (
    child === '' ||
    (!child.startsWith(`..${sep}`) && child !== '..' && !isAbsolute(child))
  );
}

interface ActivityFileMessages {
  notFound: string;
  outsideRoot: string;
  notRegularFile: string;
  changedWhileOpening: string;
  unreadable: string;
}

export interface OpenedActivityFile {
  handle: FileHandle;
  path: string;
  size: number;
  dev: number | bigint;
  ino: number | bigint;
}

export async function openActivityFile(
  candidate: string,
  allowedRoots: readonly string[],
  messages: ActivityFileMessages,
): Promise<OpenedActivityFile> {
  const { handle, info: opened } = await openActivityHandle(
    candidate,
    messages,
  );
  try {
    const canonicalPath = await realpath(candidate);
    if (!opened.isFile()) {
      throw new ActivityError('invalid', messages.notRegularFile);
    }
    const canonicalRoots = await Promise.all(
      allowedRoots.map((root) => realpath(root).catch(() => resolve(root))),
    );
    if (!canonicalRoots.some((root) => isPathWithin(root, canonicalPath))) {
      throw new ActivityError('locator_outside_root', messages.outsideRoot);
    }
    const current = await openActivityHandle(canonicalPath, messages);
    try {
      if (opened.dev !== current.info.dev || opened.ino !== current.info.ino) {
        throw new ActivityError('unreadable', messages.changedWhileOpening);
      }
    } finally {
      await current.handle.close();
    }
    return {
      handle,
      path: canonicalPath,
      size: opened.size,
      dev: opened.dev,
      ino: opened.ino,
    };
  } catch (error) {
    await handle.close().catch(() => undefined);
    if (error instanceof ActivityError) throw error;
    throw new ActivityError('unreadable', messages.unreadable, {
      cause: error,
    });
  }
}

async function openActivityHandle(
  path: string,
  messages: ActivityFileMessages,
) {
  // Windows has no O_NOFOLLOW. Validate the leaf around each open and match
  // both observations to the held descriptor before any activity bytes are read.
  const before =
    process.platform === 'win32'
      ? await lstat(path).catch((error: unknown) => {
          throw classifyOpenError(error, messages);
        })
      : null;
  if (before?.isSymbolicLink()) {
    throw new ActivityError('locator_outside_root', messages.outsideRoot);
  }
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  ).catch((error: unknown) => {
    throw classifyOpenError(error, messages);
  });
  try {
    const info = await handle.stat();
    if (before !== null) {
      const after = await lstat(path);
      if (after.isSymbolicLink()) {
        throw new ActivityError('locator_outside_root', messages.outsideRoot);
      }
      if (
        before.dev !== info.dev ||
        before.ino !== info.ino ||
        after.dev !== info.dev ||
        after.ino !== info.ino
      ) {
        throw new ActivityError('unreadable', messages.changedWhileOpening);
      }
    }
    return { handle, info };
  } catch (error) {
    await handle.close().catch(() => undefined);
    if (error instanceof ActivityError) throw error;
    throw new ActivityError('unreadable', messages.unreadable, {
      cause: error,
    });
  }
}

function classifyOpenError(
  error: unknown,
  messages: ActivityFileMessages,
): ActivityError {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') {
    return new ActivityError('not_found', messages.notFound, { cause: error });
  }
  if (code === 'ELOOP') {
    return new ActivityError('locator_outside_root', messages.outsideRoot, {
      cause: error,
    });
  }
  return new ActivityError('unreadable', messages.unreadable, {
    cause: error,
  });
}

export interface JsonlTailLine {
  readonly start: number;
  readonly boundaryBytes: Buffer;
  readonly entry: Record<string, unknown>;
}

export interface JsonlTailWindowResult {
  readonly lines: JsonlTailLine[];
  readonly boundReached: boolean;
}

function isPlainJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse JSON-object lines backwards from the end of `bytes`, keeping the newest
 * `maxEntries` entries so hitting the scan budget drops oldest history rather
 * than newest records.
 */
export function scanJsonlTailWindow(input: {
  readonly bytes: Buffer;
  readonly windowStart: number;
  readonly skipFirstPartialLine: boolean;
  readonly maxEntries: number;
  readonly maxElapsedMs: number;
  readonly limitError: () => Error;
}): JsonlTailWindowResult {
  const { bytes, windowStart, skipFirstPartialLine } = input;
  const budget = createScanBudget({
    maxEntries: input.maxEntries,
    maxElapsedMs: input.maxElapsedMs,
    limitError: input.limitError,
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

  const reversed: JsonlTailLine[] = [];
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
    if (!isPlainJsonRecord(parsed)) continue;
    reversed.push({
      start: windowStart + lineStartInBuf,
      boundaryBytes: lineBytes,
      entry: parsed,
    });
  }
  reversed.reverse();
  return { lines: reversed, boundReached };
}

/**
 * Read a bounded tail window ending at `windowEnd` and parse its JSONL object
 * lines in reverse. Peeks one byte before `windowStart` when non-zero so a
 * byte-aligned window starting right after LF does not discard its first line.
 */
export async function readJsonlTailWindow(input: {
  readonly reader: PositionalReader;
  readonly windowEnd: number;
  readonly maxBytes: number;
  readonly maxEntries: number;
  readonly maxElapsedMs: number;
  readonly limitError: () => Error;
}): Promise<JsonlTailWindowResult> {
  const windowStart = Math.max(0, input.windowEnd - input.maxBytes);
  const readStart = windowStart > 0 ? windowStart - 1 : 0;
  const rawBytes = await readBytesAt(
    input.reader,
    readStart,
    input.windowEnd - readStart,
  );
  const skipFirstPartialLine = windowStart > 0 && rawBytes[0] !== 0x0a;
  const bytes = windowStart > 0 ? rawBytes.subarray(1) : rawBytes;
  return scanJsonlTailWindow({
    bytes,
    windowStart,
    skipFirstPartialLine,
    maxEntries: input.maxEntries,
    maxElapsedMs: input.maxElapsedMs,
    limitError: input.limitError,
  });
}

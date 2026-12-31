import { randomUUID } from 'node:crypto';
import {
  appendFile,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { isSwarmDonePost } from './mentions.js';
import { loadPlan } from './plan.js';
import {
  COORDINATOR_ALIAS,
  DEFAULT_CHANNEL,
  canAccessChannel,
  getOwn,
  type SwarmBoardEntry,
  type SwarmCaller,
  type SwarmPlanContent,
  type SwarmPlanFile,
  type SwarmStateFile,
  type WatchdogEpochView,
} from './types.js';

/** Bounded in-memory board tail window; older entries stream on demand from `board.jsonl`. */
export const MAX_CACHED_BOARD_ENTRIES = 512;

const STREAM_CHUNK_BYTES = 65_536;
const MAX_TRACKED_STALLS_AFTER_REAL = 2;

export interface BoardReadAfterOptions {
  readonly limit?: number;
  readonly maxSeq?: number;
  readonly predicate?: (entry: SwarmBoardEntry) => boolean;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createInitialState(): SwarmStateFile {
  return {
    version: 1,
    active: false,
    title: null,
    coordinatorReadSeq: { [DEFAULT_CHANNEL]: 0 },
    members: {},
    channels: {
      [DEFAULT_CHANNEL]: {
        name: DEFAULT_CHANNEL,
        description:
          'Default public swarm channel (always visible to everyone)',
        archived: false,
        createdAt: Date.now(),
      },
    },
  };
}

function loadState(raw: SwarmStateFile | null): SwarmStateFile {
  if (raw === null) return createInitialState();
  if (
    !isPlainObject(raw) ||
    raw.version !== 1 ||
    !isPlainObject(raw.members) ||
    !isPlainObject(raw.channels) ||
    !isPlainObject(raw.coordinatorReadSeq)
  ) {
    throw new Error('corrupted swarm.json: expected version 1 state object');
  }
  for (const [key, member] of Object.entries(raw.members)) {
    if (
      !isPlainObject(member) ||
      typeof member.agentRuntime !== 'string' ||
      member.agentRuntime.trim() === ''
    ) {
      throw new Error(
        `corrupted swarm.json: member '${key}' must have a non-empty agentRuntime`,
      );
    }
  }
  return raw;
}

interface LoadedBoardIndex {
  tail: SwarmBoardEntry[];
  truncated: boolean;
  headSeq: number;
  lastDoneSeq: number;
  lastRealPost: SwarmBoardEntry | null;
  stallsAfterLastReal: SwarmBoardEntry[];
  lastPostByAuthor: Map<string, { seq: number; ts: number }>;
}

function createEmptyBoardIndex(): LoadedBoardIndex {
  return {
    tail: [],
    truncated: false,
    headSeq: 0,
    lastDoneSeq: 0,
    lastRealPost: null,
    stallsAfterLastReal: [],
    lastPostByAuthor: new Map(),
  };
}

function applyLoadedBoardEntry(
  index: LoadedBoardIndex,
  entry: SwarmBoardEntry,
): void {
  index.headSeq = entry.seq;
  index.tail.push(entry);
  if (index.tail.length > MAX_CACHED_BOARD_ENTRIES) {
    index.tail.shift();
    index.truncated = true;
  }
  if (entry.kind !== 'stall') {
    index.lastPostByAuthor.set(entry.from, { seq: entry.seq, ts: entry.ts });
    index.stallsAfterLastReal.length = 0;
    if (isSwarmDonePost(entry)) {
      index.lastDoneSeq = entry.seq;
      index.lastRealPost = null;
    } else {
      index.lastRealPost = entry;
    }
  } else if (
    index.lastRealPost !== null &&
    entry.seq > index.lastRealPost.seq &&
    index.stallsAfterLastReal.length < MAX_TRACKED_STALLS_AFTER_REAL
  ) {
    index.stallsAfterLastReal.push(entry);
  }
}

/**
 * Single-source-of-truth durable store for one Team's Swarm under
 * `<stateDir>/<dispatcherId>/<teamId>/`:
 *
 * - `board.jsonl`: append-only NDJSON, sole authority for monotonic `seq`.
 *   Cold loads stream fixed 64 KiB `Buffer` chunks scanning raw `0x0a` bytes,
 *   retaining only the bounded {@link MAX_CACHED_BOARD_ENTRIES} tail plus O(1)
 *   indexes in memory and repairing an unterminated EOF line in O(1) IO
 *   (`appendFile('\n')` for a complete entry or `truncate(validByteOffset)`
 *   for a crash-truncated tail).
 * - `swarm.json`: atomic temp+rename roster/channel/read-cursor state.
 * - `plan.json`: atomic temp+rename goal/tasks/threads state.
 *
 * All mutations serialize through an internal promise tail that wraps ONLY
 * local state/disk IO — callers must invoke Core APIs (`members.*`,
 * `submitLeader`) and external event listeners OUTSIDE `withLock`.
 */
export class SwarmStore {
  private readonly statePath: string;
  private readonly boardPath: string;
  private readonly planPath: string;
  private queue: Promise<void> = Promise.resolve();
  private stateLoaded = false;
  private boardAndPlanLoaded = false;
  private state: SwarmStateFile = createInitialState();
  private stateVersion = 0;
  private plan: SwarmPlanFile = loadPlan(null);
  private index: LoadedBoardIndex = createEmptyBoardIndex();

  constructor(private readonly dir: string) {
    this.statePath = join(dir, 'swarm.json');
    this.boardPath = join(dir, 'board.jsonl');
    this.planPath = join(dir, 'plan.json');
  }

  /**
   * Serialize a state-only read/write touching ONLY `swarm.json`, independent
   * of `plan.json` and `board.jsonl`.
   */
  withStateLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      await this.ensureStateLoaded();
      return fn();
    });
  }

  /** Serialize one full-store operation without ever holding locks across Core calls. */
  withLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      await this.ensureStateLoaded();
      await this.ensureBoardAndPlanLoaded();
      return fn();
    });
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async ensureStateLoaded(): Promise<void> {
    if (this.stateLoaded) return;
    this.state = loadState(await readJsonFile(this.statePath));
    this.stateVersion += 1;
    this.stateLoaded = true;
  }

  private async ensureBoardAndPlanLoaded(): Promise<void> {
    if (this.boardAndPlanLoaded) return;
    this.plan = loadPlan(await readJsonFile(this.planPath));
    this.index = await readAndRepairBoardIndex(this.boardPath);
    this.boardAndPlanLoaded = true;
  }

  currentState(): SwarmStateFile {
    return this.state;
  }

  currentPlan(): SwarmPlanFile {
    return this.plan;
  }

  /** Bounded in-memory tail of the board (up to {@link MAX_CACHED_BOARD_ENTRIES}). */
  currentBoard(): readonly SwarmBoardEntry[] {
    return this.index.tail;
  }

  isBoardTruncated(): boolean {
    return this.index.truncated;
  }

  latestSeq(): number {
    return this.index.headSeq;
  }

  lastPostForAuthor(alias: string): { seq: number; ts: number } | null {
    return this.index.lastPostByAuthor.get(alias) ?? null;
  }

  /** Zero-copy O(1) watchdog epoch snapshot backed by streaming cold iteration. */
  currentWatchdogEpoch(): WatchdogEpochView {
    const {
      headSeq,
      lastDoneSeq,
      lastRealPost,
      stallsAfterLastReal,
      lastPostByAuthor,
    } = this.index;
    return {
      state: this.state,
      headSeq,
      stateVersion: this.stateVersion,
      lastDoneSeq,
      lastRealPost,
      stallsAfterLastReal,
      lastPostByAuthor,
      forEachEpochEntry: (visitor) =>
        this.forEachEntryAfter(lastDoneSeq, visitor),
    };
  }

  /**
   * Visit board entries with `seq > afterSeq` in ascending order, serving from
   * the bounded tail cache when covered and streaming `board.jsonl` otherwise.
   * Returning `false` from `visitor` stops iteration immediately.
   */
  async forEachEntryAfter(
    afterSeq: number,
    visitor: (entry: SwarmBoardEntry) => boolean | void,
  ): Promise<void> {
    const { tail, truncated } = this.index;
    if (!truncated || (tail.length > 0 && afterSeq >= tail[0]!.seq - 1)) {
      for (const entry of tail) {
        if (entry.seq <= afterSeq) continue;
        if (visitor(entry) === false) break;
      }
      return;
    }
    await forEachBoardEntry(this.boardPath, (entry) => {
      if (entry.seq <= afterSeq) return;
      return visitor(entry);
    });
  }

  /**
   * Read board entries with `seq > afterSeq`, optionally filtered and bounded
   * by `limit` / `maxSeq` with early streaming stop so large boards never
   * materialize unnecessary rows.
   */
  async readEntriesAfter(
    afterSeq: number,
    options?: BoardReadAfterOptions,
  ): Promise<SwarmBoardEntry[]> {
    const limit = options?.limit;
    const maxSeq = options?.maxSeq;
    const predicate = options?.predicate;
    const matched: SwarmBoardEntry[] = [];
    await this.forEachEntryAfter(afterSeq, (entry) => {
      if (maxSeq !== undefined && entry.seq > maxSeq) return false;
      if (predicate === undefined || predicate(entry)) {
        matched.push(entry);
        if (limit !== undefined && matched.length >= limit) return false;
      }
    });
    return matched;
  }

  /**
   * Read the latest `limit` matching board entries. Serves directly from the
   * bounded tail when sufficient; otherwise streams `board.jsonl` into an
   * O(limit) rolling window without materializing full history.
   */
  async readLatestEntries(
    limit: number,
    predicate: (entry: SwarmBoardEntry) => boolean,
  ): Promise<SwarmBoardEntry[]> {
    const recent = this.index.tail.filter(predicate);
    if (!this.index.truncated || recent.length >= limit) {
      return recent.length > limit
        ? recent.slice(recent.length - limit)
        : recent;
    }
    const ring: SwarmBoardEntry[] = [];
    await forEachBoardEntry(this.boardPath, (entry) => {
      if (!predicate(entry)) return;
      ring.push(entry);
      if (ring.length > limit) ring.shift();
    });
    return ring;
  }

  /**
   * Read exact board entries by sequence number, stopping as soon as all
   * requested seqs are found or `maxWanted` is passed.
   */
  async readEntriesBySeqs(
    wanted: ReadonlySet<number>,
  ): Promise<SwarmBoardEntry[]> {
    if (wanted.size === 0) return [];
    let minWanted = Infinity;
    let maxWanted = 0;
    for (const seq of wanted) {
      if (seq < minWanted) minWanted = seq;
      if (seq > maxWanted) maxWanted = seq;
    }
    const matched: SwarmBoardEntry[] = [];
    await this.forEachEntryAfter(minWanted - 1, (entry) => {
      if (entry.seq > maxWanted) return false;
      if (wanted.has(entry.seq)) {
        matched.push(entry);
        if (matched.length >= wanted.size) return false;
      }
    });
    return matched;
  }

  async saveState(): Promise<void> {
    try {
      await atomicWriteJson(this.statePath, this.state);
      this.stateVersion += 1;
    } catch (error) {
      this.stateLoaded = false;
      throw error;
    }
  }

  async savePlan(content: SwarmPlanContent): Promise<SwarmPlanFile> {
    const plan: SwarmPlanFile = {
      ...content,
      version: 1,
      updatedAt: Date.now(),
    };
    await atomicWriteJson(this.planPath, plan);
    this.plan = plan;
    return plan;
  }

  async appendBoard(input: {
    readonly from: string;
    readonly channel: string;
    readonly text: string;
    readonly mentions: readonly string[];
    readonly kind?: 'stall';
  }): Promise<SwarmBoardEntry> {
    await mkdir(this.dir, { recursive: true });
    const entry: SwarmBoardEntry = {
      seq: this.index.headSeq + 1,
      ts: Date.now(),
      from: input.from,
      channel: input.channel,
      text: input.text,
      mentions: [...input.mentions],
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
    };
    try {
      await appendFile(this.boardPath, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch (error) {
      this.boardAndPlanLoaded = false;
      throw error;
    }
    applyLoadedBoardEntry(this.index, entry);
    return entry;
  }

  /**
   * Advance per-channel cursors through every contiguous covered entry up to
   * the highest observed seq in O(1) memory. Entries authored by the caller or
   * `kind: 'stall'` entries are never unread gaps (matching doorbell bundling),
   * while any unobserved real post from another author halts advancement.
   */
  async advanceReadCursors(
    caller: SwarmCaller,
    observed: readonly SwarmBoardEntry[],
  ): Promise<void> {
    const cursors =
      caller.role === COORDINATOR_ALIAS
        ? this.state.coordinatorReadSeq
        : getOwn(this.state.members, caller.alias)?.readSeq;
    if (cursors === undefined) return;

    const observedSeqs = new Set(observed.map((entry) => entry.seq));
    const openChannels = new Set<string>();
    let minOpenCursor = Infinity;
    for (const entry of observed) {
      if (!canAccessChannel(this.state, caller, entry.channel)) continue;
      const cursor = getOwn(cursors, entry.channel) ?? 0;
      if (entry.seq > cursor) {
        openChannels.add(entry.channel);
        if (cursor < minOpenCursor) minOpenCursor = cursor;
      }
    }
    if (openChannels.size === 0) return;

    const lastObserved = observed.at(-1)!.seq;
    let updated = false;
    await this.forEachEntryAfter(minOpenCursor, (entry) => {
      if (entry.seq > lastObserved || openChannels.size === 0) return false;
      if (
        !openChannels.has(entry.channel) ||
        entry.seq <= (getOwn(cursors, entry.channel) ?? 0)
      ) {
        return;
      }
      if (
        observedSeqs.has(entry.seq) ||
        entry.from === caller.alias ||
        entry.kind === 'stall'
      ) {
        cursors[entry.channel] = entry.seq;
        updated = true;
      } else {
        openChannels.delete(entry.channel);
      }
    });
    if (updated) await this.saveState();
  }

  /** Fast check used during Team rebuild/launch to see whether `swarm.json` is active. */
  async isPersistedActive(): Promise<boolean> {
    return this.withStateLock(async () => this.state.active);
  }
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
  return JSON.parse(raw) as T;
}

async function atomicWriteText(
  filePath: string,
  content: string,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const temp = join(dir, `.tmp-${randomUUID()}`);
  try {
    await writeFile(temp, content, 'utf8');
    await rename(temp, filePath);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function atomicWriteJson(
  filePath: string,
  value: unknown,
): Promise<void> {
  await atomicWriteText(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function parseStrictBoardLine(
  trimmed: string,
  lineNumber: number,
): SwarmBoardEntry {
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(`corrupted board.jsonl line ${lineNumber}`);
  }
  if (!isValidBoardEntry(parsed)) {
    throw new Error(`invalid board.jsonl entry at line ${lineNumber}`);
  }
  return parsed;
}

async function forEachBoardEntry(
  filePath: string,
  visitor: (entry: SwarmBoardEntry) => boolean | void,
): Promise<void> {
  let fh;
  try {
    fh = await open(filePath, 'r');
  } catch (error) {
    if (isEnoent(error)) return;
    throw error;
  }
  let lineNumber = 0;
  try {
    for await (const line of fh.readLines({ encoding: 'utf8' })) {
      lineNumber += 1;
      const trimmed = line.trim();
      if (trimmed === '') continue;
      if (visitor(parseStrictBoardLine(trimmed, lineNumber)) === false) break;
    }
  } finally {
    await fh.close();
  }
}

/**
 * Stream `board.jsonl` in fixed raw `Buffer` chunks scanning `0x0a` bytes so
 * UTF-8 offsets remain exact. Retains only the bounded 512-entry tail plus
 * O(1) indexes, and repairs an unterminated EOF line in place (`appendFile`
 * for a valid trailing entry, `truncate` to `validByteOffset` for a truncated
 * or malformed trailing line).
 */
async function readAndRepairBoardIndex(
  filePath: string,
): Promise<LoadedBoardIndex> {
  const index = createEmptyBoardIndex();
  let fh;
  try {
    fh = await open(filePath, 'r');
  } catch (error) {
    if (isEnoent(error)) return index;
    throw error;
  }

  let totalBytes = 0;
  let validByteOffset = 0;
  let pendingChunks: Buffer[] = [];
  let pendingBytes = 0;
  let lineNumber = 0;

  try {
    const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    for (;;) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      let start = 0;
      while (start < bytesRead) {
        const nl = chunk.indexOf(0x0a, start);
        if (nl === -1 || nl >= bytesRead) {
          const tailSlice = Buffer.from(chunk.subarray(start, bytesRead));
          pendingChunks.push(tailSlice);
          pendingBytes += tailSlice.length;
          totalBytes += tailSlice.length;
          break;
        }
        const segment = chunk.subarray(start, nl);
        const lineBuf =
          pendingChunks.length === 0
            ? segment
            : Buffer.concat(
                [...pendingChunks, segment],
                pendingBytes + segment.length,
              );
        pendingChunks = [];
        pendingBytes = 0;
        totalBytes += segment.length + 1;
        lineNumber += 1;

        const trimmed = lineBuf.toString('utf8').trim();
        if (trimmed !== '') {
          applyLoadedBoardEntry(
            index,
            parseStrictBoardLine(trimmed, lineNumber),
          );
        }
        validByteOffset = totalBytes;
        start = nl + 1;
      }
    }
  } finally {
    await fh.close();
  }

  if (pendingBytes > 0) {
    const trailing = Buffer.concat(pendingChunks, pendingBytes)
      .toString('utf8')
      .trim();
    if (trailing === '') {
      await truncate(filePath, validByteOffset);
    } else {
      let parsed: unknown = null;
      let valid = false;
      try {
        parsed = JSON.parse(trailing);
        valid = isValidBoardEntry(parsed);
      } catch {
        valid = false;
      }
      if (valid) {
        applyLoadedBoardEntry(index, parsed as SwarmBoardEntry);
        await appendFile(filePath, '\n', 'utf8');
      } else {
        await truncate(filePath, validByteOffset);
      }
    }
  }

  return index;
}

function isValidBoardEntry(value: unknown): value is SwarmBoardEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj['seq'] === 'number' &&
    Number.isInteger(obj['seq']) &&
    obj['seq'] > 0 &&
    typeof obj['ts'] === 'number' &&
    typeof obj['from'] === 'string' &&
    typeof obj['channel'] === 'string' &&
    typeof obj['text'] === 'string' &&
    Array.isArray(obj['mentions'])
  );
}

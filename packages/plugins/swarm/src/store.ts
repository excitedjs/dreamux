import { randomUUID } from 'node:crypto';
import {
  appendFile,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { loadPlan } from './plan.js';

import {
  DEFAULT_CHANNEL,
  UNKNOWN_LEGACY_RUNTIME,
  type SwarmBoardEntry,
  type SwarmMemberRecord,
  type SwarmPlanContent,
  type SwarmPlanFile,
  type SwarmStateFile,
} from './types.js';

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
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

type StoredMember = Omit<SwarmMemberRecord, 'agentRuntime'> & {
  readonly agentRuntime?: string | null;
};

function loadState(
  raw:
    | (Omit<SwarmStateFile, 'members'> & {
        readonly members: Record<string, StoredMember>;
      })
    | null,
): SwarmStateFile {
  if (raw === null) return createInitialState();
  return {
    version: raw.version,
    active: raw.active,
    title: raw.title,
    coordinatorReadSeq: raw.coordinatorReadSeq,
    channels: raw.channels,
    members: Object.fromEntries(
      Object.entries(raw.members).map(([key, member]) => [
        key,
        {
          alias: member.alias,
          concreteName: member.concreteName,
          addedBy: member.addedBy,
          workspace: member.workspace,
          agentRuntime: member.agentRuntime ?? UNKNOWN_LEGACY_RUNTIME,
          channels: member.channels,
          killed: member.killed,
          readSeq: Object.fromEntries(
            Object.entries(member.readSeq).filter(
              ([channel]) =>
                channel === DEFAULT_CHANNEL ||
                member.channels.includes(channel),
            ),
          ),
        },
      ]),
    ),
  };
}

/**
 * Single-source-of-truth durable store for one Team's Swarm under
 * `<stateDir>/<dispatcherId>/<teamId>/`:
 *
 * - `board.jsonl`: append-only NDJSON, sole authority for monotonic `seq`.
 *   On load, any truncated trailing line or missing final newline left behind
 *   by a crash is repaired atomically before subsequent appends so later posts
 *   never concatenate onto a partial record.
 * - `swarm.json`: atomic temp+rename roster/channel/read-cursor state.
 * - `plan.json`: atomic temp+rename goal/tasks/threads state.
 *
 * All mutations serialize through an internal promise tail that wraps ONLY
 * local state/disk IO — callers must invoke Core APIs (`members.*`,
 * `submitLeader`) and external event listeners OUTSIDE `withLock`.
 * Failed state mutations and board appends invalidate their cached data. A
 * plan replacement enters the cache only after its atomic write succeeds.
 */
export class SwarmStore {
  private readonly statePath: string;
  private readonly boardPath: string;
  private readonly planPath: string;
  private queue: Promise<void> = Promise.resolve();
  private stateLoaded = false;
  private boardAndPlanLoaded = false;
  private state: SwarmStateFile = createInitialState();
  private plan: SwarmPlanFile = loadPlan(null);
  private board: SwarmBoardEntry[] = [];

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
    this.stateLoaded = true;
  }

  private async ensureBoardAndPlanLoaded(): Promise<void> {
    if (this.boardAndPlanLoaded) return;
    this.plan = loadPlan(await readJsonFile(this.planPath));
    this.board = await readAndRepairBoardEntries(this.boardPath);
    this.boardAndPlanLoaded = true;
  }

  currentState(): SwarmStateFile {
    return this.state;
  }

  currentPlan(): SwarmPlanFile {
    return this.plan;
  }

  currentBoard(): readonly SwarmBoardEntry[] {
    return this.board;
  }

  latestSeq(): number {
    return this.board.length === 0 ? 0 : this.board[this.board.length - 1]!.seq;
  }

  async saveState(): Promise<void> {
    try {
      await atomicWriteJson(this.statePath, this.state);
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
      seq: this.latestSeq() + 1,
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
    this.board.push(entry);
    return entry;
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

/**
 * Read complete valid JSONL entries from `board.jsonl`. Only an unterminated
 * trailing line at EOF (crash mid-append) is truncated/repaired; a complete
 * newline-terminated malformed line throws loudly instead of silently dropping
 * committed history.
 */
async function readAndRepairBoardEntries(
  filePath: string,
): Promise<SwarmBoardEntry[]> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isEnoent(error)) return [];
    throw error;
  }
  if (raw === '') return [];
  const hasTrailingNewline = raw.endsWith('\n');
  const lines = raw.split('\n');
  const entries: SwarmBoardEntry[] = [];
  let needsRepair = !hasTrailingNewline;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed === '') continue;
    const isUnterminatedEof = !hasTrailingNewline && i === lines.length - 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      if (isUnterminatedEof) {
        needsRepair = true;
        break;
      }
      throw new Error(`corrupted board.jsonl line ${i + 1}`);
    }
    if (isValidBoardEntry(parsed)) {
      entries.push(parsed);
    } else {
      if (isUnterminatedEof) {
        needsRepair = true;
        break;
      }
      throw new Error(`invalid board.jsonl entry at line ${i + 1}`);
    }
  }

  if (needsRepair) {
    const repaired =
      entries.length === 0
        ? ''
        : `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
    await atomicWriteText(filePath, repaired);
  }
  return entries;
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

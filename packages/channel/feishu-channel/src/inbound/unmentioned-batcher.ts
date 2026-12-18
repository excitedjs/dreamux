/**
 * Per-conversation aggregation and throttling for unmentioned human group
 * messages when effective `require_mention` is `false`.
 *
 * Busy groups would otherwise wake the model on every casual line and flood
 * context. Each conversation (`targetKey(target)`) maintains an independent
 * volatile buffer with:
 * - quiet-window debounce (`debounceMs`, default 5s) merging rapid bursts;
 * - a max-wait ceiling (`maxWaitMs`, default 15s) from the first buffered item;
 * - a per-conversation minimum interval (`cooldownMs`, default 60s, globally
 *   overridable via `unmentioned_cooldown_ms` in Feishu channel config);
 * - bounded batch size (`maxMessages = 20`, `maxChars = 24_000`), dropping the
 *   oldest buffered messages on overflow and recording `omittedCount`.
 *
 * When an `@-mentioned` human message arrives in the same conversation,
 * `drain(target)` cancels any pending timer and hands the buffered context to
 * that single turn immediately. Volatile in-memory state only — `close()`
 * clears every timer and drops unsent buffers without blocking teardown.
 */
import type { FeishuInboundEvent } from '@excitedjs/feishu-transport';

import { targetKey, type FeishuTarget } from '../routing/target.js';

export const DEFAULT_UNMENTIONED_DEBOUNCE_MS = 5_000;
export const DEFAULT_UNMENTIONED_MAX_WAIT_MS = 15_000;
export const DEFAULT_UNMENTIONED_COOLDOWN_MS = 60_000;
/** Node.js 32-bit signed `setTimeout` maximum (~24.8 days), preventing silent 1ms overflow. */
export const MAX_UNMENTIONED_COOLDOWN_MS = 2_147_483_647;
export const DEFAULT_UNMENTIONED_MAX_MESSAGES = 20;
export const DEFAULT_UNMENTIONED_MAX_CHARS = 24_000;

export function isValidUnmentionedCooldownMs(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_UNMENTIONED_COOLDOWN_MS
  );
}

export interface UnmentionedBatch {
  readonly target: FeishuTarget;
  readonly expectedTeamName: string | null;
  readonly events: readonly FeishuInboundEvent[];
  readonly omittedCount: number;
}

export interface UnmentionedFlushHandle {
  /** False once invalidated by a route change (`clearChat`) or batcher `close()`. */
  isValid(): boolean;
}

export interface SequencedUnmentionedEvent {
  readonly seq: number;
  readonly event: FeishuInboundEvent;
}

export interface DrainedUnmentionedMessages {
  readonly expectedTeamName: string | null;
  readonly events: readonly FeishuInboundEvent[];
  readonly omittedCount: number;
  /** Monotonic arrival sequence per event so concurrent restores stay chronological. */
  readonly entries?: readonly SequencedUnmentionedEvent[];
  /** Effective cooldown interval (ms) active for the drained bucket so restore preserves it. */
  readonly cooldownMs?: number;
  /** Timestamp of the last real flush before this drain, if any, so a failed drain preserves cooldown without inventing a new flush. */
  readonly previousFlushAt?: number;
  /** Monotonic identifier for this drain's flush record so restore only rolls back its own record, even within the same millisecond. */
  readonly drainId?: number;
}

export interface FeishuUnmentionedGroupBatcherOptions {
  readonly debounceMs?: number;
  readonly maxWaitMs?: number;
  readonly cooldownMs?: number;
  readonly maxMessages?: number;
  readonly maxChars?: number;
  readonly now?: () => number;
  readonly onFlush: (
    batch: UnmentionedBatch,
    handle: UnmentionedFlushHandle,
  ) => Promise<void> | void;
}

interface PendingBucket {
  target: FeishuTarget;
  expectedTeamName: string | null;
  entries: SequencedUnmentionedEvent[];
  totalChars: number;
  omittedCount: number;
  firstQueuedAt: number;
  lastEnqueuedAt: number;
  cooldownMs: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface ActiveFlight {
  readonly target: FeishuTarget;
  promise: Promise<void>;
  invalidated: boolean;
}

interface LastFlushRecord {
  readonly at: number;
  readonly expiresAt: number;
  readonly chatId: string;
  readonly expectedTeamName: string | null;
  readonly drainId?: number;
}

export function formatBatchedMessageBlock(
  attrs: Readonly<Record<string, string>>,
  body: string,
): string {
  const keys = ['message_id', 'sender_id', 'sender_name', 'create_time'];
  const renderedAttrs = keys
    .filter((k) => attrs[k] !== undefined && attrs[k] !== '')
    .map((k) => `${k}="${escapeXmlAttr(attrs[k]!)}"`)
    .join(' ');
  const open =
    renderedAttrs === '' ? '<message>' : `<message ${renderedAttrs}>`;
  return `${open}\n${body}\n</message>`;
}

/**
 * Cut rendered XML text at `maxLen` without splitting an escaped entity
 * (`&amp;`), a Channel-owned tag (`<message ...>`), or a UTF-16 surrogate pair.
 */
function truncateXmlSafe(value: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (value.length <= maxLen) return value;
  let kept = value.slice(0, maxLen);
  const openTag = kept.lastIndexOf('<');
  if (openTag > kept.lastIndexOf('>')) kept = kept.slice(0, openTag);
  const openEntity = kept.lastIndexOf('&');
  if (openEntity > kept.lastIndexOf(';')) kept = kept.slice(0, openEntity);
  const last = kept.charCodeAt(kept.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) kept = kept.slice(0, -1);
  return kept;
}

function renderedLength(blocks: readonly string[], omitted: number): number {
  const prefixLen = omitted > 0 ? `<omitted count="${omitted}" />`.length : 0;
  const count = blocks.length + (omitted > 0 ? 1 : 0);
  const separators = count > 1 ? count - 1 : 0;
  let total = prefixLen + separators;
  for (const block of blocks) total += block.length;
  return total;
}

/**
 * Enforce the rendered character budget after XML escaping and enrichment so
 * escaped payloads (e.g. `&` -> `&amp;`) cannot exceed `maxChars`. Keeps the
 * most recent message(s), accounts for `<omitted count="N" />` and newline
 * separators, and truncates a single oversized block at XML-safe boundaries.
 */
export function renderCappedBatchBlocks(
  blocks: readonly string[],
  initialOmitted: number,
  maxChars: number = DEFAULT_UNMENTIONED_MAX_CHARS,
): { text: string; keptCount: number } {
  const kept = [...blocks];
  let omitted = initialOmitted;
  while (kept.length > 1 && renderedLength(kept, omitted) > maxChars) {
    kept.shift();
    omitted += 1;
  }
  const prefix = omitted > 0 ? `<omitted count="${omitted}" />\n` : '';
  if (kept.length === 1) {
    const remaining = maxChars - prefix.length;
    if (remaining <= 0) {
      kept.length = 0;
    } else if (kept[0]!.length > remaining) {
      const closing = '\n</message>';
      const marker = '\n…[truncated]';
      const suffix = kept[0]!.endsWith(closing)
        ? `${marker}${closing}`
        : marker;
      if (remaining > suffix.length) {
        const cut = truncateXmlSafe(kept[0]!, remaining - suffix.length);
        if (cut !== '') {
          kept[0] = `${cut}${suffix}`;
        } else {
          const fallback = truncateXmlSafe(kept[0]!, remaining);
          if (fallback === '') kept.length = 0;
          else kept[0] = fallback;
        }
      } else {
        const cut = truncateXmlSafe(kept[0]!, remaining);
        if (cut === '') kept.length = 0;
        else kept[0] = cut;
      }
    }
  }
  const text =
    prefix !== ''
      ? kept.length > 0
        ? `${prefix}${kept.join('\n')}`
        : prefix.trimEnd()
      : kept.join('\n');
  return {
    text: text.length > maxChars ? truncateXmlSafe(text, maxChars) : text,
    keptCount: kept.length,
  };
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function estimateEventChars(event: FeishuInboundEvent): number {
  return Math.max(1, event.rawContent.length);
}

export class FeishuUnmentionedGroupBatcher {
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly cooldownMs: number;
  private readonly maxMessages: number;
  private readonly maxChars: number;
  private readonly now: () => number;
  private readonly onFlush: (
    batch: UnmentionedBatch,
    handle: UnmentionedFlushHandle,
  ) => Promise<void> | void;
  private readonly buckets = new Map<string, PendingBucket>();
  private readonly inFlightTails = new Map<string, Promise<void>>();
  private readonly allInFlight = new Set<ActiveFlight>();
  private readonly pendingEnqueues = new Map<string, Set<Promise<void>>>();
  private readonly lastFlushedAt = new Map<string, LastFlushRecord>();
  private nextSeq = 0;
  private nextDrainId = 0;
  private policyEpoch = 0;
  private closed = false;

  constructor(opts: FeishuUnmentionedGroupBatcherOptions) {
    this.debounceMs = opts.debounceMs ?? DEFAULT_UNMENTIONED_DEBOUNCE_MS;
    this.maxWaitMs = opts.maxWaitMs ?? DEFAULT_UNMENTIONED_MAX_WAIT_MS;
    this.cooldownMs = opts.cooldownMs ?? DEFAULT_UNMENTIONED_COOLDOWN_MS;
    this.maxMessages = opts.maxMessages ?? DEFAULT_UNMENTIONED_MAX_MESSAGES;
    this.maxChars = opts.maxChars ?? DEFAULT_UNMENTIONED_MAX_CHARS;
    this.now = opts.now ?? (() => Date.now());
    this.onFlush = opts.onFlush;
  }

  /** Buffer one accepted unmentioned human group message and schedule its flush. */
  enqueue(
    target: FeishuTarget,
    expectedTeamName: string | null,
    event: FeishuInboundEvent,
    cooldownMs?: number,
  ): void {
    if (this.closed) return;
    const key = targetKey(target);
    const effectiveCooldownMs = cooldownMs ?? this.cooldownMs;
    const currentNow = this.now();
    this.pruneExpiredFlushes(currentNow);
    let bucket = this.buckets.get(key);
    if (bucket !== undefined && bucket.expectedTeamName !== expectedTeamName) {
      if (bucket.timer !== null) clearTimeout(bucket.timer);
      this.buckets.delete(key);
      bucket = undefined;
    }
    if (bucket === undefined) {
      bucket = {
        target,
        expectedTeamName,
        entries: [],
        totalChars: 0,
        omittedCount: 0,
        firstQueuedAt: currentNow,
        lastEnqueuedAt: currentNow,
        cooldownMs: effectiveCooldownMs,
        timer: null,
      };
      this.buckets.set(key, bucket);
    } else {
      bucket.target = target;
      bucket.lastEnqueuedAt = currentNow;
      bucket.cooldownMs = effectiveCooldownMs;
    }

    bucket.entries.push({ seq: ++this.nextSeq, event });
    bucket.totalChars += estimateEventChars(event);

    while (
      bucket.entries.length > this.maxMessages ||
      (bucket.entries.length > 1 && bucket.totalChars > this.maxChars)
    ) {
      const dropped = bucket.entries.shift();
      if (dropped === undefined) break;
      bucket.totalChars = Math.max(
        0,
        bucket.totalChars - estimateEventChars(dropped.event),
      );
      bucket.omittedCount += 1;
    }

    const debounceAt = currentNow + this.debounceMs;
    const maxWaitAt = bucket.firstQueuedAt + this.maxWaitMs;
    const targetAt = Math.min(debounceAt, maxWaitAt);
    const lastFlush = this.lastFlushedAt.get(key);
    const cooldownUntil =
      lastFlush !== undefined ? lastFlush.at + effectiveCooldownMs : 0;
    const delay = Math.max(0, Math.max(targetAt, cooldownUntil) - currentNow);

    if (bucket.timer !== null) clearTimeout(bucket.timer);
    bucket.timer = setTimeout(() => {
      this.fire(key);
    }, delay);
  }

  /**
   * Restore previously drained unmentioned messages into `target`'s bucket
   * merged in strict arrival-sequence order when the carrying `@-mention`
   * failed before delivery while the route and those drained senders remained
   * valid.
   */
  restore(target: FeishuTarget, drained: DrainedUnmentionedMessages): void {
    if (this.closed || drained.events.length === 0) return;
    const key = targetKey(target);
    const currentNow = this.now();
    this.pruneExpiredFlushes(currentNow);
    const existing = this.buckets.get(key);
    if (
      existing !== undefined &&
      existing.expectedTeamName !== drained.expectedTeamName
    ) {
      return;
    }
    const allowedSet = new Set(drained.events);
    const restoredEntries: SequencedUnmentionedEvent[] =
      drained.entries !== undefined
        ? drained.entries.filter((entry) => allowedSet.has(entry.event))
        : drained.events.map((event) => ({ seq: ++this.nextSeq, event }));
    if (restoredEntries.length === 0) return;
    const mergedEntries =
      existing !== undefined
        ? [...restoredEntries, ...existing.entries].sort(
            (a, b) => a.seq - b.seq,
          )
        : [...restoredEntries].sort((a, b) => a.seq - b.seq);
    let omittedCount =
      drained.omittedCount +
      (existing !== undefined ? existing.omittedCount : 0);
    let totalChars = mergedEntries.reduce(
      (sum, entry) => sum + estimateEventChars(entry.event),
      0,
    );
    while (
      mergedEntries.length > this.maxMessages ||
      (mergedEntries.length > 1 && totalChars > this.maxChars)
    ) {
      const dropped = mergedEntries.shift();
      if (dropped === undefined) break;
      totalChars = Math.max(0, totalChars - estimateEventChars(dropped.event));
      omittedCount += 1;
    }
    const bucket: PendingBucket = existing ?? {
      target,
      expectedTeamName: drained.expectedTeamName,
      entries: [],
      totalChars: 0,
      omittedCount: 0,
      firstQueuedAt: currentNow,
      lastEnqueuedAt: currentNow,
      cooldownMs: drained.cooldownMs ?? this.cooldownMs,
      timer: null,
    };
    bucket.target = target;
    bucket.entries = mergedEntries;
    bucket.totalChars = totalChars;
    bucket.omittedCount = omittedCount;
    bucket.lastEnqueuedAt = currentNow;
    if (drained.cooldownMs !== undefined) {
      bucket.cooldownMs = drained.cooldownMs;
    }
    this.buckets.set(key, bucket);

    let cooldownUntil = 0;
    const activeFlush = this.lastFlushedAt.get(key);
    if (activeFlush !== undefined) {
      if (
        drained.drainId !== undefined &&
        activeFlush.drainId === drained.drainId
      ) {
        if (drained.previousFlushAt !== undefined) {
          if (
            bucket.cooldownMs > 0 &&
            drained.previousFlushAt + bucket.cooldownMs > currentNow
          ) {
            this.lastFlushedAt.set(key, {
              at: drained.previousFlushAt,
              expiresAt: drained.previousFlushAt + bucket.cooldownMs,
              chatId: target.chatId,
              expectedTeamName: bucket.expectedTeamName,
            });
            cooldownUntil = drained.previousFlushAt + bucket.cooldownMs;
          } else {
            this.lastFlushedAt.delete(key);
          }
        } else {
          // No real flush preceded the failed drain; do not treat the failed drain as a fresh flush.
          this.lastFlushedAt.delete(key);
        }
      } else {
        // A newer flush or drain occurred after this drain; keep and honor its cooldown deadline.
        cooldownUntil = Math.max(
          activeFlush.expiresAt,
          activeFlush.at + bucket.cooldownMs,
        );
      }
    }

    const debounceAt = currentNow + this.debounceMs;
    const maxWaitAt = bucket.firstQueuedAt + this.maxWaitMs;
    const targetAt = Math.min(debounceAt, maxWaitAt);
    const delay = Math.max(0, Math.max(targetAt, cooldownUntil) - currentNow);
    if (bucket.timer !== null) clearTimeout(bucket.timer);
    bucket.timer = setTimeout(() => {
      this.fire(key);
    }, delay);
  }

  /**
   * Register an unmentioned message that is still in its pre-`enqueue` async
   * phase (`projectInbound`/`learnTopicRoot`) so an arriving `@-mention`
   * snapshots and waits for earlier unmentioned arrivals before draining.
   */
  beginPendingEnqueue(target: FeishuTarget): () => void {
    const key = targetKey(target);
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    let set = this.pendingEnqueues.get(key);
    if (set === undefined) {
      set = new Set();
      this.pendingEnqueues.set(key, set);
    }
    set.add(done);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.pendingEnqueues.get(key);
      if (current !== undefined) {
        current.delete(done);
        if (current.size === 0) this.pendingEnqueues.delete(key);
      }
      release();
    };
  }

  /** Snapshot currently in-progress pre-enqueue unmentioned arrivals for `target`. */
  snapshotPendingEnqueues(target: FeishuTarget): Promise<void> | null {
    const set = this.pendingEnqueues.get(targetKey(target));
    if (set === undefined || set.size === 0) return null;
    return Promise.all([...set]).then(() => undefined);
  }

  /**
   * Synchronously cancel any pending unmentioned bucket for `target` and return
   * its buffered messages so an arriving `@-mentioned` message absorbs them in
   * one turn. Writes nothing when no pending bucket exists.
   */
  drain(target: FeishuTarget): DrainedUnmentionedMessages | null {
    const key = targetKey(target);
    const bucket = this.buckets.get(key);
    if (bucket === undefined) return null;
    if (bucket.timer !== null) clearTimeout(bucket.timer);
    this.buckets.delete(key);
    const now = this.now();
    this.pruneExpiredFlushes(now);
    const previousFlushAt = this.lastFlushedAt.get(key)?.at;
    const drainId = ++this.nextDrainId;
    this.recordFlush(
      key,
      bucket.target.chatId,
      bucket.expectedTeamName,
      now,
      bucket.cooldownMs,
      drainId,
    );
    return {
      expectedTeamName: bucket.expectedTeamName,
      events: bucket.entries.map((entry) => entry.event),
      entries: bucket.entries,
      omittedCount: bucket.omittedCount,
      cooldownMs: bucket.cooldownMs,
      drainId,
      ...(previousFlushAt !== undefined ? { previousFlushAt } : {}),
    };
  }

  /** Monotonic epoch advanced synchronously on every `clearChat` route/access change. */
  routeEpoch(): number {
    return this.policyEpoch;
  }

  /**
   * Wait for any already-fired unmentioned batch chain for `target` to finish
   * settling before an arriving `@-mentioned` message submits, preserving
   * chronological order without dropping accepted messages or racing turns.
   */
  async waitForInFlight(target: FeishuTarget): Promise<void> {
    const key = targetKey(target);
    for (;;) {
      const tail = this.inFlightTails.get(key);
      if (tail === undefined) return;
      await tail;
      if (this.inFlightTails.get(key) === tail) return;
    }
  }

  /**
   * Update effective cooldown for pending buckets and active flush records
   * owned by `teamName` in `chatId` without dropping buffered entries or
   * invalidating in-flight flushes. Used on same-Team cooldown-only rebinds.
   */
  updateChatCooldown(
    chatId: string,
    teamName: string,
    nextCooldownMs: number,
  ): void {
    if (this.closed) return;
    const currentNow = this.now();
    for (const [key, record] of [...this.lastFlushedAt]) {
      if (record.chatId !== chatId || record.expectedTeamName !== teamName) {
        continue;
      }
      if (nextCooldownMs <= 0 || record.at + nextCooldownMs <= currentNow) {
        this.lastFlushedAt.delete(key);
      } else {
        this.lastFlushedAt.set(key, {
          ...record,
          expiresAt: record.at + nextCooldownMs,
        });
      }
    }
    for (const [key, bucket] of this.buckets) {
      if (
        bucket.target.chatId !== chatId ||
        bucket.expectedTeamName !== teamName
      ) {
        continue;
      }
      bucket.cooldownMs = nextCooldownMs;
      const debounceAt = bucket.lastEnqueuedAt + this.debounceMs;
      const maxWaitAt = bucket.firstQueuedAt + this.maxWaitMs;
      const targetAt = Math.min(debounceAt, maxWaitAt);
      const lastFlush = this.lastFlushedAt.get(key);
      const cooldownUntil =
        lastFlush !== undefined ? lastFlush.at + nextCooldownMs : 0;
      const delay = Math.max(0, Math.max(targetAt, cooldownUntil) - currentNow);
      if (bucket.timer !== null) clearTimeout(bucket.timer);
      bucket.timer = setTimeout(() => {
        this.fire(key);
      }, delay);
    }
  }

  /** Drop buffered batches, invalidate EVERY active in-flight flush, and clear cooldown state for a chat whose routing changed. */
  clearChat(chatId: string): void {
    this.policyEpoch += 1;
    for (const [key, bucket] of [...this.buckets]) {
      if (bucket.target.chatId !== chatId) continue;
      if (bucket.timer !== null) clearTimeout(bucket.timer);
      this.buckets.delete(key);
    }
    for (const flight of this.allInFlight) {
      if (flight.target.chatId === chatId) {
        flight.invalidated = true;
      }
    }
    for (const [key, record] of [...this.lastFlushedAt]) {
      if (record.chatId === chatId) {
        this.lastFlushedAt.delete(key);
      }
    }
  }

  /** Cancel all pending timers, invalidate all in-flight flushes, and drop unsent buffers during teardown. */
  close(): void {
    this.closed = true;
    for (const bucket of this.buckets.values()) {
      if (bucket.timer !== null) clearTimeout(bucket.timer);
    }
    for (const flight of this.allInFlight) {
      flight.invalidated = true;
    }
    this.buckets.clear();
    this.allInFlight.clear();
    this.inFlightTails.clear();
    this.lastFlushedAt.clear();
  }

  /** Number of tracked map entries across buckets, in-flight flushes, and cooldowns (for tests). */
  trackedCounts(): {
    buckets: number;
    inFlight: number;
    lastFlushedAt: number;
  } {
    return {
      buckets: this.buckets.size,
      inFlight: this.allInFlight.size,
      lastFlushedAt: this.lastFlushedAt.size,
    };
  }

  private recordFlush(
    key: string,
    chatId: string,
    expectedTeamName: string | null,
    now: number,
    cooldownMs: number,
    drainId?: number,
  ): void {
    this.pruneExpiredFlushes(now);
    if (cooldownMs <= 0) {
      this.lastFlushedAt.delete(key);
      return;
    }
    this.lastFlushedAt.set(key, {
      at: now,
      expiresAt: now + cooldownMs,
      chatId,
      expectedTeamName,
      ...(drainId !== undefined ? { drainId } : {}),
    });
  }

  private pruneExpiredFlushes(now: number): void {
    for (const [key, record] of this.lastFlushedAt) {
      if (record.expiresAt <= now) {
        this.lastFlushedAt.delete(key);
      }
    }
  }

  private fire(key: string): void {
    if (this.closed) return;
    const bucket = this.buckets.get(key);
    if (bucket === undefined) return;
    if (bucket.timer !== null) clearTimeout(bucket.timer);
    this.buckets.delete(key);
    this.recordFlush(
      key,
      bucket.target.chatId,
      bucket.expectedTeamName,
      this.now(),
      bucket.cooldownMs,
    );
    const batch: UnmentionedBatch = {
      target: bucket.target,
      expectedTeamName: bucket.expectedTeamName,
      events: bucket.entries.map((entry) => entry.event),
      omittedCount: bucket.omittedCount,
    };
    const previous = this.inFlightTails.get(key);
    const flight: ActiveFlight = {
      target: bucket.target,
      promise: Promise.resolve(),
      invalidated: false,
    };
    const handle: UnmentionedFlushHandle = {
      isValid: () => !this.closed && !flight.invalidated,
    };
    if (previous === undefined) {
      this.allInFlight.add(flight);
      let syncResult: Promise<void> | void;
      try {
        syncResult = this.onFlush(batch, handle);
      } catch {
        this.allInFlight.delete(flight);
        return;
      }
      if (syncResult === undefined) {
        this.allInFlight.delete(flight);
        return;
      }
      const settled = Promise.resolve(syncResult)
        .catch(() => undefined)
        .finally(() => {
          this.allInFlight.delete(flight);
          if (this.inFlightTails.get(key) === settled) {
            this.inFlightTails.delete(key);
          }
        });
      flight.promise = settled;
      this.inFlightTails.set(key, settled);
      return;
    }
    this.allInFlight.add(flight);
    const settled = previous
      .then(() => {
        if (!handle.isValid()) return;
        return this.onFlush(batch, handle);
      })
      .catch(() => undefined)
      .finally(() => {
        this.allInFlight.delete(flight);
        if (this.inFlightTails.get(key) === settled) {
          this.inFlightTails.delete(key);
        }
      });
    flight.promise = settled;
    this.inFlightTails.set(key, settled);
  }
}

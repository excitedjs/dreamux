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
export const DEFAULT_UNMENTIONED_MAX_MESSAGES = 20;
export const DEFAULT_UNMENTIONED_MAX_CHARS = 24_000;

export interface UnmentionedBatch {
  readonly target: FeishuTarget;
  readonly expectedTeamName: string | null;
  readonly generation: number;
  readonly events: readonly FeishuInboundEvent[];
  readonly omittedCount: number;
}

export interface DrainedUnmentionedMessages {
  readonly expectedTeamName: string | null;
  readonly events: readonly FeishuInboundEvent[];
  readonly omittedCount: number;
}

export interface FeishuUnmentionedGroupBatcherOptions {
  readonly debounceMs?: number;
  readonly maxWaitMs?: number;
  readonly cooldownMs?: number;
  readonly maxMessages?: number;
  readonly maxChars?: number;
  readonly now?: () => number;
  readonly onFlush: (batch: UnmentionedBatch) => void;
}

interface PendingBucket {
  target: FeishuTarget;
  expectedTeamName: string | null;
  events: FeishuInboundEvent[];
  totalChars: number;
  omittedCount: number;
  firstQueuedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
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
 * Enforce the rendered character budget after XML escaping and enrichment so
 * escaped payloads (e.g. `&` -> `&amp;`) cannot exceed `maxChars`. Keeps the
 * most recent message(s) and prepends `<omitted count="N" />` when needed.
 */
export function renderCappedBatchBlocks(
  blocks: readonly string[],
  initialOmitted: number,
  maxChars: number = DEFAULT_UNMENTIONED_MAX_CHARS,
): { text: string; keptCount: number } {
  const kept = [...blocks];
  let omitted = initialOmitted;
  let total = kept.reduce((sum, b) => sum + b.length, 0);
  while (kept.length > 1 && total > maxChars) {
    const dropped = kept.shift();
    if (dropped === undefined) break;
    total -= dropped.length;
    omitted += 1;
  }
  const output =
    omitted > 0 ? [`<omitted count="${omitted}" />`, ...kept] : kept;
  return { text: output.join('\n'), keptCount: kept.length };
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
  private readonly onFlush: (batch: UnmentionedBatch) => void;
  private readonly buckets = new Map<string, PendingBucket>();
  private readonly lastFlushedAt = new Map<string, number>();
  private readonly generations = new Map<string, number>();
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
  ): void {
    if (this.closed) return;
    const key = targetKey(target);
    const currentNow = this.now();
    let bucket = this.buckets.get(key);
    if (bucket !== undefined && bucket.expectedTeamName !== expectedTeamName) {
      if (bucket.timer !== null) clearTimeout(bucket.timer);
      this.buckets.delete(key);
      this.bumpGeneration(key);
      bucket = undefined;
    }
    if (bucket === undefined) {
      bucket = {
        target,
        expectedTeamName,
        events: [],
        totalChars: 0,
        omittedCount: 0,
        firstQueuedAt: currentNow,
        timer: null,
      };
      this.buckets.set(key, bucket);
    } else {
      bucket.target = target;
    }

    bucket.events.push(event);
    bucket.totalChars += estimateEventChars(event);

    while (
      bucket.events.length > this.maxMessages ||
      (bucket.events.length > 1 && bucket.totalChars > this.maxChars)
    ) {
      const dropped = bucket.events.shift();
      if (dropped === undefined) break;
      bucket.totalChars = Math.max(
        0,
        bucket.totalChars - estimateEventChars(dropped),
      );
      bucket.omittedCount += 1;
    }

    const debounceAt = currentNow + this.debounceMs;
    const maxWaitAt = bucket.firstQueuedAt + this.maxWaitMs;
    const targetAt = Math.min(debounceAt, maxWaitAt);
    const lastFlush = this.lastFlushedAt.get(key);
    const cooldownUntil =
      lastFlush !== undefined ? lastFlush + this.cooldownMs : 0;
    const delay = Math.max(0, Math.max(targetAt, cooldownUntil) - currentNow);

    if (bucket.timer !== null) clearTimeout(bucket.timer);
    bucket.timer = setTimeout(() => {
      this.fire(key);
    }, delay);
  }

  /**
   * Synchronously cancel any pending unmentioned batch for `target`, bump its
   * generation (superseding any in-flight flush), and return its buffered
   * messages so an arriving `@-mentioned` message absorbs them in one turn.
   */
  drain(target: FeishuTarget): DrainedUnmentionedMessages | null {
    const key = targetKey(target);
    this.bumpGeneration(key);
    const bucket = this.buckets.get(key);
    if (bucket === undefined) return null;
    if (bucket.timer !== null) clearTimeout(bucket.timer);
    this.buckets.delete(key);
    this.lastFlushedAt.set(key, this.now());
    return {
      expectedTeamName: bucket.expectedTeamName,
      events: bucket.events,
      omittedCount: bucket.omittedCount,
    };
  }

  /** Drop buffered unmentioned batches and supersede in-flight flushes for a chat whose routing changed. */
  clearChat(chatId: string): void {
    for (const [key, bucket] of [...this.buckets]) {
      if (bucket.target.chatId !== chatId) continue;
      if (bucket.timer !== null) clearTimeout(bucket.timer);
      this.buckets.delete(key);
      this.bumpGeneration(key);
    }
    for (const key of [...this.generations.keys()]) {
      if (key === chatId || key.startsWith(`${chatId}:`)) {
        this.bumpGeneration(key);
      }
    }
  }

  /** Whether a fired batch has not been superseded by a newer `@-mention` or route change. */
  isCurrentGeneration(target: FeishuTarget, generation: number): boolean {
    if (this.closed) return false;
    return (this.generations.get(targetKey(target)) ?? 0) === generation;
  }

  /** Cancel all pending timers and drop unsent buffers during teardown. */
  close(): void {
    this.closed = true;
    for (const bucket of this.buckets.values()) {
      if (bucket.timer !== null) clearTimeout(bucket.timer);
    }
    this.buckets.clear();
    this.lastFlushedAt.clear();
    this.generations.clear();
  }

  private bumpGeneration(key: string): number {
    const next = (this.generations.get(key) ?? 0) + 1;
    this.generations.set(key, next);
    return next;
  }

  private fire(key: string): void {
    if (this.closed) return;
    const bucket = this.buckets.get(key);
    if (bucket === undefined) return;
    if (bucket.timer !== null) clearTimeout(bucket.timer);
    this.buckets.delete(key);
    this.lastFlushedAt.set(key, this.now());
    const generation = this.generations.get(key) ?? 0;
    this.generations.set(key, generation);
    this.onFlush({
      target: bucket.target,
      expectedTeamName: bucket.expectedTeamName,
      generation,
      events: bucket.events,
      omittedCount: bucket.omittedCount,
    });
  }
}

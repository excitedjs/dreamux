/**
 * Pending inbound submissions this session has sent to Core.
 *
 * The Channel makes the operator's message visible before it submits it, and
 * registers the message's `(sourceId, recipientKey) -> anchor` here without
 * disturbing any open card. Only when Core publishes `teammate.input` for that
 * `(sourceId, recipientKey)` does the COT adapter claim the anchor, switch the
 * recipient to it, open the receipt card, and suppress echoing the already
 * visible user body. Submissions that Core refuses or deduplicates never emit
 * `teammate.input`, so their entry is released on return without creating a
 * ghost card or disturbing an open one.
 */
import type { FeishuTarget } from '../routing/target.js';
import {
  matchesReleasedTarget,
  type VisibleMessageAnchor,
} from './recipients.js';

const FEISHU_INBOUND_CORRELATIONS_MAX = 256;

export interface PendingInboundAnchor {
  readonly recipientKey: string;
  readonly anchor: VisibleMessageAnchor;
}

export class FeishuInboundCorrelations {
  private readonly pending = new Map<string, Set<PendingInboundAnchor>>();
  private size = 0;

  /** Hold a caller-owned id and anchor until its input fact arrives or invoke returns. */
  begin(sourceId: string, entry: PendingInboundAnchor): () => void {
    if (sourceId === '' || this.size >= FEISHU_INBOUND_CORRELATIONS_MAX) {
      return () => undefined;
    }
    const token: PendingInboundAnchor = {
      recipientKey: entry.recipientKey,
      anchor: entry.anchor,
    };
    let tokens = this.pending.get(sourceId);
    if (tokens === undefined) {
      tokens = new Set();
      this.pending.set(sourceId, tokens);
    }
    tokens.add(token);
    this.size += 1;
    return () => this.drop(sourceId, token);
  }

  /** Claim this session's pending anchor for `(sourceId, recipientKey)` once. */
  consume(
    sourceId: string | null,
    recipientKey: string,
  ): VisibleMessageAnchor | null {
    if (sourceId === null) return null;
    const tokens = this.pending.get(sourceId);
    if (tokens === undefined) return null;
    for (const token of tokens) {
      if (token.recipientKey === recipientKey) {
        this.drop(sourceId, token);
        return token.anchor;
      }
    }
    return null;
  }

  /** Drop pending inbound anchors whose target was just released or moved. */
  dropForTarget(recipientKey: string, target: FeishuTarget): void {
    for (const [sourceId, tokens] of this.pending) {
      for (const token of tokens) {
        if (
          token.recipientKey === recipientKey &&
          matchesReleasedTarget(token.anchor, target)
        ) {
          this.drop(sourceId, token);
        }
      }
    }
  }

  clear(): void {
    this.pending.clear();
    this.size = 0;
  }

  /** Idempotent: the release the caller holds and a consumed entry are the same token. */
  private drop(sourceId: string, token: PendingInboundAnchor): void {
    const tokens = this.pending.get(sourceId);
    if (tokens === undefined || !tokens.delete(token)) return;
    this.size -= 1;
    if (tokens.size === 0) this.pending.delete(sourceId);
  }
}

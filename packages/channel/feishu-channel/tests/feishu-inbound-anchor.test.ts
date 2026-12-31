import { describe, expect, it } from 'vitest';

import { FeishuInboundCorrelations } from '../src/cot/inbound-correlations.js';
import type { VisibleMessageAnchor } from '../src/cot/recipients.js';
import { chatTarget } from '../src/routing/target.js';

function anchor(messageId: string, chatId = 'oc_chat'): VisibleMessageAnchor {
  const target = chatTarget(chatId, 'group');
  return { chatId, messageId, target, servingTarget: target };
}

describe('FeishuInboundCorrelations', () => {
  it('claims a caller id and anchor for the matching recipient, exactly once', () => {
    const correlations = new FeishuInboundCorrelations();
    const expected = anchor('om_1');
    const release = correlations.begin('message-own', {
      recipientKey: 'leader\0alpha',
      anchor: expected,
    });

    expect(correlations.consume('message-own', 'leader\0beta')).toBeNull();
    expect(correlations.consume('message-own', 'leader\0alpha')).toEqual(
      expected,
    );
    expect(correlations.consume('message-own', 'leader\0alpha')).toBeNull();
    release();
  });

  it("does not recognize another producer's caller id", () => {
    const correlations = new FeishuInboundCorrelations();
    const release = correlations.begin('message-own', {
      recipientKey: 'leader\0alpha',
      anchor: anchor('om_1'),
    });

    // A cron fire, a task push-back, and a restart notice all carry a
    // source_id: recognition is a comparison, never a presence check.
    expect(correlations.consume('message-other', 'leader\0alpha')).toBeNull();
    release();
  });

  it('recognizes no id at all when the input carries none', () => {
    const correlations = new FeishuInboundCorrelations();
    correlations.begin('message-own', {
      recipientKey: 'leader\0alpha',
      anchor: anchor('om_1'),
    });

    expect(correlations.consume(null, 'leader\0alpha')).toBeNull();
  });

  it('releases an in-flight id when team.submit returns without its fact', () => {
    const correlations = new FeishuInboundCorrelations();
    const release = correlations.begin('message-own', {
      recipientKey: 'leader\0alpha',
      anchor: anchor('om_1'),
    });
    release();

    expect(correlations.consume('message-own', 'leader\0alpha')).toBeNull();
  });

  it('lets the caller release an id the input fact already consumed', () => {
    const correlations = new FeishuInboundCorrelations();
    const first = anchor('om_1');
    const second = anchor('om_2');
    const release = correlations.begin('message-own', {
      recipientKey: 'leader\0alpha',
      anchor: first,
    });
    expect(correlations.consume('message-own', 'leader\0alpha')).toEqual(first);

    // The release the caller holds and the consumed entry are the same token,
    // so the `finally` release must not free a concurrent repeat's token.
    const releaseSecond = correlations.begin('message-own', {
      recipientKey: 'leader\0alpha',
      anchor: second,
    });
    release();
    expect(correlations.consume('message-own', 'leader\0alpha')).toEqual(
      second,
    );
    releaseSecond();
  });

  it('supports concurrent repeats of one source id without stale release', () => {
    const correlations = new FeishuInboundCorrelations();
    const first = anchor('om_1');
    const second = anchor('om_2');
    const releaseFirst = correlations.begin('message-shared', {
      recipientKey: 'leader\0alpha',
      anchor: first,
    });
    const releaseSecond = correlations.begin('message-shared', {
      recipientKey: 'leader\0alpha',
      anchor: second,
    });

    expect(correlations.consume('message-shared', 'leader\0alpha')).toEqual(
      first,
    );
    releaseFirst();
    expect(correlations.consume('message-shared', 'leader\0alpha')).toEqual(
      second,
    );
    releaseSecond();
  });

  it('drops pending inbound anchors when their route target is released', () => {
    const correlations = new FeishuInboundCorrelations();
    const released = anchor('om_1', 'oc_released');
    const kept = anchor('om_2', 'oc_kept');
    correlations.begin('msg-1', {
      recipientKey: 'leader\0alpha',
      anchor: released,
    });
    correlations.begin('msg-2', {
      recipientKey: 'leader\0alpha',
      anchor: kept,
    });

    correlations.dropForTarget(
      'leader\0alpha',
      chatTarget('oc_released', 'group'),
    );

    expect(correlations.consume('msg-1', 'leader\0alpha')).toBeNull();
    expect(correlations.consume('msg-2', 'leader\0alpha')).toEqual(kept);
  });

  it('bounds in-flight ids and fails open beyond the limit', () => {
    const correlations = new FeishuInboundCorrelations();
    const releases: Array<() => void> = [];
    for (let index = 0; index < 256; index += 1) {
      releases.push(
        correlations.begin(`message-${index}`, {
          recipientKey: 'dispatcher',
          anchor: anchor(`om_${index}`),
        }),
      );
    }
    const overflowRelease = correlations.begin('message-overflow', {
      recipientKey: 'dispatcher',
      anchor: anchor('om_overflow'),
    });

    expect(correlations.consume('message-overflow', 'dispatcher')).toBeNull();

    for (const release of releases) release();
    overflowRelease();
  });

  it('clear releases every pending id', () => {
    const correlations = new FeishuInboundCorrelations();
    correlations.begin('message-own', {
      recipientKey: 'dispatcher',
      anchor: anchor('om_1'),
    });
    correlations.clear();

    expect(correlations.consume('message-own', 'dispatcher')).toBeNull();
  });
});

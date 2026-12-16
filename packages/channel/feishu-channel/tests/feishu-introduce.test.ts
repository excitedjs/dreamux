/**
 * Issue #62 — group `/introduce` hard contract.
 *
 * The rule under test: in a group, `/introduce` triggers if and only if the
 * sender is on the allowlist; no `@`-mention of our bot is required, and being
 * "any member of an allowlisted group" is NOT enough.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  defaultDispatcherAccessState,
  type DispatcherAccessState,
} from '../src/access/state.js';
import { dreamuxFeishuGate, generatePairingToken } from '../src/access/gate.js';
import { TransactionalStore } from '@excitedjs/dreamux-utils';
import {
  canRunIntroduce,
  detectIntroduce,
  introduceAckText,
  introduceDenyReason,
  introducedPeers,
} from '../src/introduce.js';
import {
  CHAT_BOTS_FILENAME,
  type ChatBotsState,
  clearBaselineIfCurrent,
  listChatBots,
  loadChatBots,
  observeKnownBot,
  pendingBaseline,
  recordBotAdded,
  trustIntroducedBots,
  trustedBotIds,
} from '../src/chat-bots-store.js';
import type { Mention } from '@excitedjs/feishu-transport';

type StateOverride = Partial<
  Omit<DispatcherAccessState, 'group'> & {
    group?: Partial<DispatcherAccessState['group']>;
  }
>;

function state(overrides: StateOverride = {}): DispatcherAccessState {
  const base = defaultDispatcherAccessState();
  return {
    ...base,
    ...overrides,
    group: { ...base.group, ...(overrides.group ?? {}) },
  };
}

function textContent(text: string): string {
  return JSON.stringify({ text });
}

describe('canRunIntroduce — allowlist policy: sender-scoped, not group-scoped', () => {
  it('authorizes an allowlisted sender in an allowlisted chat', () => {
    const access = state({
      allow_users: ['user-a'],
      group: { policy: 'allowlist', allow_chats: ['chat-a'] },
    });
    expect(
      canRunIntroduce(access, {
        chatType: 'group',
        chatId: 'chat-a',
        senderId: 'user-a',
      }),
    ).toBe(true);
  });

  it('rejects a non-allowlisted sender even in an allowlisted chat', () => {
    const access = state({
      allow_users: ['user-a'],
      group: { policy: 'allowlist', allow_chats: ['chat-a'] },
    });
    expect(
      canRunIntroduce(access, {
        chatType: 'group',
        chatId: 'chat-a',
        senderId: 'user-x',
      }),
    ).toBe(false);
  });

  it('rejects an allowlisted sender in a chat that is not allowlisted', () => {
    const access = state({
      allow_users: ['user-a'],
      group: { policy: 'allowlist', allow_chats: ['chat-a'] },
    });
    expect(
      canRunIntroduce(access, {
        chatType: 'group',
        chatId: 'chat-other',
        senderId: 'user-a',
      }),
    ).toBe(false);
  });

  it('does NOT treat "any member of an allowlisted group" as authorized (empty allowlist)', () => {
    const access = state({
      allow_users: [],
      group: { policy: 'allowlist', allow_chats: ['chat-a'] },
    });
    expect(
      canRunIntroduce(access, {
        chatType: 'group',
        chatId: 'chat-a',
        senderId: 'anyone',
      }),
    ).toBe(false);
  });

  it('never fires for direct messages', () => {
    const access = state({
      allow_users: ['user-a'],
      group: { policy: 'allowlist', allow_chats: ['chat-a'] },
    });
    expect(
      canRunIntroduce(access, {
        chatType: 'p2p',
        chatId: 'chat-a',
        senderId: 'user-a',
      }),
    ).toBe(false);
  });
});

describe('canRunIntroduce — follow-user policy: allow_chats is ignored', () => {
  // Ordinary delivery now trusts a listed `allow_chats` group under
  // `follow-user`. `/introduce` intentionally stays sender-scoped: it checks
  // `allow_users` without requiring the chat to be listed, so an allowed sender
  // may introduce even in an unlisted group.
  it('authorizes an allow_user in a group that is NOT in allow_chats', () => {
    const access = state({
      allow_users: ['user-a'],
      group: { policy: 'follow-user', allow_chats: [] },
    });
    expect(
      canRunIntroduce(access, {
        chatType: 'group',
        chatId: 'brand-new-chat',
        senderId: 'user-a',
      }),
    ).toBe(true);
  });

  it('authorizes an allow_user even when allow_chats names only other chats', () => {
    const access = state({
      allow_users: ['user-a'],
      group: { policy: 'follow-user', allow_chats: ['some-other-chat'] },
    });
    expect(
      canRunIntroduce(access, {
        chatType: 'group',
        chatId: 'brand-new-chat',
        senderId: 'user-a',
      }),
    ).toBe(true);
  });

  it('rejects a sender who is not on allow_users, regardless of the chat', () => {
    const access = state({
      allow_users: ['user-a'],
      group: { policy: 'follow-user', allow_chats: [] },
    });
    expect(
      canRunIntroduce(access, {
        chatType: 'group',
        chatId: 'brand-new-chat',
        senderId: 'stranger',
      }),
    ).toBe(false);
  });
});

describe('canRunIntroduce — block policy never authorizes', () => {
  it('rejects even an allow_user in an otherwise-named chat', () => {
    const access = state({
      allow_users: ['user-a'],
      group: { policy: 'block', allow_chats: ['chat-a'] },
    });
    expect(
      canRunIntroduce(access, {
        chatType: 'group',
        chatId: 'chat-a',
        senderId: 'user-a',
      }),
    ).toBe(false);
  });
});

describe('introduceDenyReason — stable diagnostic codes (issue #77)', () => {
  // canRunIntroduce is the boolean projection; every reason code maps 1:1 to a
  // rejection point and is logged verbatim, so an operator can tell an
  // introduce blocked by the allowlist apart from an ordinary gate drop.
  it('returns null (authorized) for an allowlisted sender in an allowlisted chat', () => {
    const access = state({
      allow_users: ['user-a'],
      group: { policy: 'allowlist', allow_chats: ['chat-a'] },
    });
    expect(
      introduceDenyReason(access, {
        chatType: 'group',
        chatId: 'chat-a',
        senderId: 'user-a',
      }),
    ).toBeNull();
  });

  it('returns null (authorized) for an allow_user in an unconfigured follow-user group', () => {
    const access = state({
      allow_users: ['user-a'],
      group: { policy: 'follow-user', allow_chats: [] },
    });
    expect(
      introduceDenyReason(access, {
        chatType: 'group',
        chatId: 'brand-new-chat',
        senderId: 'user-a',
      }),
    ).toBeNull();
  });

  it('reports non_group for a direct message', () => {
    const access = state({
      allow_users: ['user-a'],
      group: { policy: 'allowlist', allow_chats: ['chat-a'] },
    });
    expect(
      introduceDenyReason(access, {
        chatType: 'p2p',
        chatId: 'chat-a',
        senderId: 'user-a',
      }),
    ).toBe('non_group');
  });

  it('reports empty_sender_id when the sender id is missing', () => {
    const access = state({
      allow_users: ['user-a'],
      group: { policy: 'allowlist', allow_chats: ['chat-a'] },
    });
    expect(
      introduceDenyReason(access, {
        chatType: 'group',
        chatId: 'chat-a',
        senderId: '',
      }),
    ).toBe('empty_sender_id');
  });

  it('reports group_blocked under the block policy', () => {
    const access = state({
      allow_users: ['user-a'],
      group: { policy: 'block', allow_chats: ['chat-a'] },
    });
    expect(
      introduceDenyReason(access, {
        chatType: 'group',
        chatId: 'chat-a',
        senderId: 'user-a',
      }),
    ).toBe('group_blocked');
  });

  it('fails closed with invalid_group_policy for an unrecognized group.policy', () => {
    const access = state({
      allow_users: ['user-a'],
      group: {
        policy: 'allowlistt' as DispatcherAccessState['group']['policy'],
        allow_chats: ['chat-a'],
      },
    });
    expect(
      introduceDenyReason(access, {
        chatType: 'group',
        chatId: 'chat-other',
        senderId: 'user-a',
      }),
    ).toBe('invalid_group_policy');
    expect(
      canRunIntroduce(access, {
        chatType: 'group',
        chatId: 'chat-a',
        senderId: 'user-a',
      }),
    ).toBe(false);
  });

  it('reports chat_not_allowlisted under allowlist when the chat is not named', () => {
    const access = state({
      allow_users: ['user-a'],
      group: { policy: 'allowlist', allow_chats: ['chat-a'] },
    });
    expect(
      introduceDenyReason(access, {
        chatType: 'group',
        chatId: 'chat-other',
        senderId: 'user-a',
      }),
    ).toBe('chat_not_allowlisted');
  });

  it('does NOT report chat_not_allowlisted under follow-user (allow_chats is ignored)', () => {
    const access = state({
      allow_users: ['user-a'],
      group: { policy: 'follow-user', allow_chats: ['some-other-chat'] },
    });
    expect(
      introduceDenyReason(access, {
        chatType: 'group',
        chatId: 'chat-other',
        senderId: 'user-a',
      }),
    ).toBeNull();
  });

  it('reports sender_not_followed when allow_users is empty (the misleading case)', () => {
    const access = state({
      allow_users: [],
      group: { policy: 'allowlist', allow_chats: ['chat-a'] },
    });
    expect(
      introduceDenyReason(access, {
        chatType: 'group',
        chatId: 'chat-a',
        senderId: 'anyone',
      }),
    ).toBe('sender_not_followed');
  });

  it('reports sender_not_followed when allow_users is non-empty but excludes the sender', () => {
    const access = state({
      allow_users: ['user-a'],
      group: { policy: 'allowlist', allow_chats: ['chat-a'] },
    });
    expect(
      introduceDenyReason(access, {
        chatType: 'group',
        chatId: 'chat-a',
        senderId: 'user-x',
      }),
    ).toBe('sender_not_followed');
  });

  it('uses exact sender-id membership without imposing a human-only allow_users gate', () => {
    const access = state({
      allow_users: ['ou_bot_manually_allowed'],
      group: { policy: 'allowlist', allow_chats: ['chat-a'] },
    });
    expect(
      introduceDenyReason(access, {
        chatType: 'group',
        chatId: 'chat-a',
        senderId: 'ou_bot_manually_allowed',
      }),
    ).toBeNull();
  });

  it('reports sender_not_followed under follow-user for a non-allow_user (NOT chat_not_allowlisted)', () => {
    // The regression guard for this PR: a stranger in an unconfigured follow-user
    // group must be denied for being off the allowlist, never for the chat being
    // unlisted — that proves the chat check is skipped under follow-user.
    const access = state({
      allow_users: ['user-a'],
      group: { policy: 'follow-user', allow_chats: [] },
    });
    expect(
      introduceDenyReason(access, {
        chatType: 'group',
        chatId: 'brand-new-chat',
        senderId: 'stranger',
      }),
    ).toBe('sender_not_followed');
  });

  it('stays consistent with canRunIntroduce across every branch', () => {
    const cases: DispatcherAccessState[] = [
      state({
        allow_users: ['user-a'],
        group: { policy: 'allowlist', allow_chats: ['chat-a'] },
      }),
      state({
        allow_users: ['user-a'],
        group: { policy: 'follow-user', allow_chats: [] },
      }),
      state({
        allow_users: ['user-a'],
        group: { policy: 'block', allow_chats: ['chat-a'] },
      }),
    ];
    const inputs = [
      { chatType: 'group', chatId: 'chat-a', senderId: 'user-a' },
      { chatType: 'p2p', chatId: 'chat-a', senderId: 'user-a' },
      { chatType: 'group', chatId: 'chat-a', senderId: '' },
      { chatType: 'group', chatId: 'chat-other', senderId: 'user-a' },
      { chatType: 'group', chatId: 'chat-a', senderId: 'user-x' },
    ];
    for (const access of cases) {
      for (const input of inputs) {
        expect(canRunIntroduce(access, input)).toBe(
          introduceDenyReason(access, input) === null,
        );
      }
    }
  });
});

describe('gate vs introduce table — ordinary trusted-chat delivery intentionally diverges', () => {
  // Ordinary delivery trusts an exact human in allow_chats under either
  // non-block group policy. /introduce mutates peer trust and therefore still
  // requires allow_users; this table is load-bearing for that deliberate split.
  // The mention is present so both paths proceed under the same premise, and
  // dm_policy defaults to pairing for each state.
  const POLICIES = ['block', 'follow-user', 'allowlist'] as const;
  const MENTION = true;

  for (const policy of POLICIES) {
    for (const chatInList of [false, true]) {
      for (const senderInList of [false, true]) {
        it(`policy=${policy} chatInList=${chatInList} senderInList=${senderInList}`, () => {
          const access = state({
            allow_users: senderInList ? ['user-a'] : [],
            group: { policy, allow_chats: chatInList ? ['chat-a'] : [] },
          });
          const gate = dreamuxFeishuGate(
            access,
            {
              sender_id: 'user-a',
              chat_id: 'chat-a',
              chat_type: 'group',
              is_bot_sender: false,
              trusted_bot: false,
              bot_mentioned: MENTION,
            },
            1_700_000_000_000,
          );
          // gateDelivers = true only when gate returns {action:'deliver'}.
          // A dm-pair action is a reply, not a delivery into the runtime.
          const gateDelivers = gate.action.action === 'deliver';
          const introAuthorized =
            introduceDenyReason(access, {
              chatType: 'group',
              chatId: 'chat-a',
              senderId: 'user-a',
            }) === null;

          const expectedGateDelivery =
            policy !== 'block' &&
            (chatInList || (policy === 'follow-user' && senderInList));
          const expectedIntroduceAuthorization =
            senderInList &&
            (policy === 'follow-user' ||
              (policy === 'allowlist' && chatInList));

          expect(gateDelivers).toBe(expectedGateDelivery);
          expect(introAuthorized).toBe(expectedIntroduceAuthorization);
          if (policy !== 'block' && chatInList && !senderInList) {
            expect(gateDelivers).toBe(true);
            expect(introAuthorized).toBe(false);
            expect(
              introduceDenyReason(access, {
                chatType: 'group',
                chatId: 'chat-a',
                senderId: 'user-a',
              }),
            ).toBe('sender_not_followed');
          }
        });
      }
    }
  }
});

// Domain-spec §Introduce parity lock, explicit: a sender whose sole status is
// "has a pending pairing entry" (not in allow_users, chat not in allow_chats)
// must NOT be authorized to run /introduce under any policy combination.
// This case is NOT covered by the general parity table above because it uses
// a sender who is in the pending list but not in any allowlist.
describe('introduce rejects senders whose only trust is a pending pairing entry', () => {
  function pendingOnlyState(policy: 'block' | 'follow-user' | 'allowlist') {
    const pendingToken = generatePairingToken();
    const s = state({
      allow_users: [],
      group: { policy, allow_chats: [] },
    });
    // Inject a fresh pending slot for sender=user-p / chat=chat-p as if the
    // gate had just handed them a pairing token.
    return {
      ...s,
      pending: {
        [pendingToken]: {
          kind: 'dm' as const,
          sender_id: 'user-p',
          chat_id: 'chat-p',
          created_at: 1_700_000_000_000,
          expires_at: 1_700_000_000_000 + 3_600_000,
          replies: 1,
        },
      },
    };
  }

  for (const policy of ['block', 'follow-user', 'allowlist'] as const) {
    for (const scope of [
      {
        label: 'DM',
        args: {
          chatType: 'p2p' as const,
          chatId: 'chat-p',
          senderId: 'user-p',
        },
      },
      {
        label: 'group',
        args: {
          chatType: 'group' as const,
          chatId: 'chat-p',
          senderId: 'user-p',
        },
      },
    ]) {
      it(`policy=${policy} scope=${scope.label} — pending-only sender is never authorized`, () => {
        const s = pendingOnlyState(policy);
        const reason = introduceDenyReason(s, scope.args);
        expect(reason).not.toBe(null);
        // Paranoia check: the pending entry actually exists so this test isn't
        // passing trivially.
        expect(Object.keys(s.pending)).toHaveLength(1);
      });
    }
  }
});

describe('detectIntroduce — no @-mention required', () => {
  it('matches a bare /introduce', () => {
    expect(detectIntroduce('text', textContent('/introduce'), [])).toBe(true);
  });

  it('matches /introduce after stripping a leading mention token', () => {
    const mentions: Mention[] = [
      { key: '@_user_1', id: { open_id: 'bot' }, name: 'Bot' },
    ];
    expect(
      detectIntroduce(
        'text',
        textContent('@_user_1 /introduce @_user_2'),
        mentions,
      ),
    ).toBe(true);
  });

  it('strips the longest mention key first when keys overlap', () => {
    // `@_user_1` is a prefix of `@_user_10`; checking the shorter key first
    // would consume a partial token and false-negate the command.
    const mentions: Mention[] = [
      { key: '@_user_1', id: { open_id: 'a' } },
      { key: '@_user_10', id: { open_id: 'b' } },
    ];
    expect(
      detectIntroduce('text', textContent('@_user_10 /introduce'), mentions),
    ).toBe(true);
  });

  it('does not match /introduce in the middle of a message', () => {
    expect(detectIntroduce('text', textContent('hello /introduce'), [])).toBe(
      false,
    );
  });

  it('does not match a longer word like /introducer', () => {
    expect(detectIntroduce('text', textContent('/introducer'), [])).toBe(false);
  });

  it('ignores non-text messages and malformed content', () => {
    expect(detectIntroduce('post', textContent('/introduce'), [])).toBe(false);
    expect(detectIntroduce('text', 'not-json', [])).toBe(false);
  });
});

describe('introducedPeers', () => {
  it('returns mentioned peers excluding our own bot, deduplicated', () => {
    const mentions: Mention[] = [
      { key: '@_user_1', id: { open_id: 'self-bot' }, name: 'Us' },
      { key: '@_user_2', id: { open_id: 'peer-a' }, name: 'Peer A' },
      { key: '@_user_3', id: { open_id: 'peer-a' }, name: 'Peer A again' },
    ];
    expect(introducedPeers(mentions, 'self-bot')).toEqual([
      { openId: 'peer-a', name: 'Peer A' },
    ]);
  });

  // #102: trust identity is strictly the mention open_id. A mention with no
  // open_id is skipped — no union_id / user_id fallback — so the trusted set
  // only ever holds ids the inbound gate can match against a sender open_id.
  it('skips a mention that has no open_id (no union_id/user_id fallback)', () => {
    const mentions: Mention[] = [
      { key: '@_user_1', id: { union_id: 'peer-union' }, name: 'Union Only' },
      { key: '@_user_2', id: { user_id: 'peer-user' }, name: 'User Only' },
      { key: '@_user_3', name: 'No Id' },
      { key: '@_user_4', id: { open_id: 'peer-a' }, name: 'Peer A' },
    ];
    expect(introducedPeers(mentions, 'self-bot')).toEqual([
      { openId: 'peer-a', name: 'Peer A' },
    ]);
  });

  it('keeps only the open_id when a mention carries both open_id and union_id', () => {
    const mentions: Mention[] = [
      {
        key: '@_user_1',
        id: { open_id: 'peer-a', union_id: 'peer-union' },
        name: 'Peer A',
      },
    ];
    // No `unionId` field on the result — union_id never enters trust.
    expect(introducedPeers(mentions, 'self-bot')).toEqual([
      { openId: 'peer-a', name: 'Peer A' },
    ]);
  });
});

describe('introduceAckText', () => {
  it('counts every introduced peer and renders display names', () => {
    expect(
      introduceAckText([
        { openId: 'peer-a', name: 'Peer A' },
        { openId: 'peer-b', name: 'Peer B' },
      ]),
    ).toBe('✅ Met 2 peers in this group: @Peer A @Peer B');
  });

  it('uses a stable non-id fallback when Feishu omits a display name', () => {
    expect(introduceAckText([{ openId: 'peer-a' }])).toBe(
      '✅ Met 1 peer in this group: @peer',
    );
  });

  it('returns null when there is no external peer to acknowledge', () => {
    expect(introduceAckText([])).toBeNull();
  });
});

describe('gate trust — only introduced bots may speak in a group', () => {
  // A peer bot @-mentioning us → bot_mentioned = true.
  function baseInbound(opts: { trusted_bot: boolean; bot_mentioned: boolean }) {
    return {
      chat_type: 'group' as const,
      chat_id: 'chat-a',
      sender_id: 'peer-bot',
      is_bot_sender: true,
      trusted_bot: opts.trusted_bot,
      bot_mentioned: opts.bot_mentioned,
    };
  }

  it('drops a bot sender that has not been introduced', () => {
    const access = state({
      group: { policy: 'allowlist', allow_chats: ['chat-a'] },
    });
    expect(
      dreamuxFeishuGate(
        access,
        baseInbound({ trusted_bot: false, bot_mentioned: true }),
      ).action,
    ).toMatchObject({ action: 'drop', reason: 'bot_untrusted' });
  });

  it('delivers a trusted bot that @-mentions us', () => {
    const access = state({
      group: { policy: 'allowlist', allow_chats: ['chat-a'] },
    });
    expect(
      dreamuxFeishuGate(
        access,
        baseInbound({ trusted_bot: true, bot_mentioned: true }),
      ).action,
    ).toMatchObject({ action: 'deliver' });
  });

  it('drops a trusted bot that does NOT @-mention us (#102)', () => {
    const access = state({
      group: { policy: 'allowlist', allow_chats: ['chat-a'] },
    });
    expect(
      dreamuxFeishuGate(
        access,
        baseInbound({ trusted_bot: true, bot_mentioned: false }),
      ).action,
    ).toMatchObject({ action: 'drop', reason: 'group_bot_not_mentioned' });
  });
});

describe('chat-bots store — awareness vs trust are separate', () => {
  let stateDir: string;
  let store: TransactionalStore<ChatBotsState>;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'dreamux-chatbots-'));
    store = new TransactionalStore({
      path: join(stateDir, CHAT_BOTS_FILENAME),
      load: () => loadChatBots(stateDir),
    });
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('observing a bot records awareness but never trust', async () => {
    await observeKnownBot(store, 'chat-a', {
      openId: 'peer-a',
      name: 'Peer A',
    });
    const entry = (await loadChatBots(stateDir)).chats['chat-a'];
    expect(entry?.known).toEqual(['peer-a']);
    expect(entry?.trusted ?? []).toEqual([]);
    expect((await trustedBotIds(store, 'chat-a')).has('peer-a')).toBe(false);
  });

  it('introducing a bot records trust (and awareness)', async () => {
    const added = await trustIntroducedBots(store, 'chat-a', [
      { openId: 'peer-a', name: 'Peer A' },
    ]);
    expect(added).toEqual(['peer-a']);
    const entry = (await loadChatBots(stateDir)).chats['chat-a'];
    expect(entry?.trusted).toEqual(['peer-a']);
    expect(entry?.known).toEqual(['peer-a']);
    expect((await trustedBotIds(store, 'chat-a')).has('peer-a')).toBe(true);
  });

  it('recordBotAdded is idempotent by event id and flags a baseline', async () => {
    expect(await recordBotAdded(store, 'chat-a', 'evt-1')).toBe(true);
    expect(await recordBotAdded(store, 'chat-a', 'evt-1')).toBe(false);
    expect((await loadChatBots(stateDir)).chats['chat-a']?.needsBaseline).toBe(
      true,
    );
  });
});

describe('chat-bots store — one-shot pending context (issue #69)', () => {
  let stateDir: string;
  let store: TransactionalStore<ChatBotsState>;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'dreamux-chatbots-pending-'));
    store = new TransactionalStore({
      path: join(stateDir, CHAT_BOTS_FILENAME),
      load: () => loadChatBots(stateDir),
    });
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('arms a generation-stamped pending baseline carrying the trusted bots', async () => {
    await trustIntroducedBots(store, 'chat-a', [
      { openId: 'peer-a', name: 'Peer A' },
    ]);
    const pending = await pendingBaseline(store, 'chat-a');
    expect(pending.needsBaseline).toBe(true);
    expect(pending.generation).toBe(1);
    expect(pending.trusted).toEqual([{ openId: 'peer-a', name: 'Peer A' }]);
  });

  it('only trusted (not passively known) bots ride the pending baseline', async () => {
    await observeKnownBot(store, 'chat-a', {
      openId: 'known-only',
      name: 'Known',
    });
    await trustIntroducedBots(store, 'chat-a', [
      { openId: 'peer-a', name: 'Peer A' },
    ]);
    expect((await pendingBaseline(store, 'chat-a')).trusted).toEqual([
      { openId: 'peer-a', name: 'Peer A' },
    ]);
  });

  it('re-introducing an already-trusted bot does not re-arm the one-shot', async () => {
    await trustIntroducedBots(store, 'chat-a', [{ openId: 'peer-a' }]);
    await clearBaselineIfCurrent(
      store,
      'chat-a',
      (await pendingBaseline(store, 'chat-a')).generation,
    );
    expect((await pendingBaseline(store, 'chat-a')).needsBaseline).toBe(false);
    const added = await trustIntroducedBots(store, 'chat-a', [
      { openId: 'peer-a' },
    ]);
    expect(added).toEqual([]);
    expect((await pendingBaseline(store, 'chat-a')).needsBaseline).toBe(false);
  });

  it('clears the flag when the generation still matches the snapshot', async () => {
    await trustIntroducedBots(store, 'chat-a', [{ openId: 'peer-a' }]);
    const snapshot = await pendingBaseline(store, 'chat-a');
    await clearBaselineIfCurrent(store, 'chat-a', snapshot.generation);
    expect((await pendingBaseline(store, 'chat-a')).needsBaseline).toBe(false);
  });

  it('does NOT clear when a newer event bumped the generation mid-enqueue', async () => {
    await trustIntroducedBots(store, 'chat-a', [{ openId: 'peer-a' }]);
    const stale = await pendingBaseline(store, 'chat-a'); // generation 1
    // A second /introduce arrives before the stale clear runs.
    await trustIntroducedBots(store, 'chat-a', [{ openId: 'peer-b' }]); // generation 2
    await clearBaselineIfCurrent(store, 'chat-a', stale.generation);
    const after = await pendingBaseline(store, 'chat-a');
    expect(after.needsBaseline).toBe(true);
    expect(after.trusted).toEqual([{ openId: 'peer-a' }, { openId: 'peer-b' }]);
  });

  it('listChatBots returns known and trusted separately, with names', async () => {
    await observeKnownBot(store, 'chat-a', {
      openId: 'known-a',
      name: 'Known A',
    });
    await trustIntroducedBots(store, 'chat-a', [
      { openId: 'peer-a', name: 'Peer A' },
    ]);
    const listing = await listChatBots(store, 'chat-a');
    expect(listing.known).toEqual([
      { openId: 'known-a', name: 'Known A' },
      { openId: 'peer-a', name: 'Peer A' },
    ]);
    expect(listing.trusted).toEqual([{ openId: 'peer-a', name: 'Peer A' }]);
  });

  // #102: a peer introduced without a name still trusts its open_id; the
  // listing omits `name` entirely rather than echoing the raw open_id as a name.
  it('trusts an open_id with no name and omits name in the listing', async () => {
    await trustIntroducedBots(store, 'chat-a', [{ openId: 'peer-noname' }]);
    expect((await trustedBotIds(store, 'chat-a')).has('peer-noname')).toBe(
      true,
    );
    const listing = await listChatBots(store, 'chat-a');
    expect(listing.trusted).toEqual([{ openId: 'peer-noname' }]);
    expect(listing.trusted[0]).not.toHaveProperty('name');
  });

  it('returns empty listings/baseline for an unknown chat', async () => {
    expect(await listChatBots(store, 'nope')).toEqual({
      known: [],
      trusted: [],
    });
    expect(await pendingBaseline(store, 'nope')).toEqual({
      needsBaseline: false,
      generation: 0,
      trusted: [],
    });
  });
});

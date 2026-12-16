/**
 * End-to-end session tests for:
 *  1. `bind_channel` whole-group `trust_group` (Dispatcher & TeamLeader)
 *  2. `bind_channel` per-group `require_mention`, unmentioned batching,
 *     reminder selection, and Option A topic-group unbound-topic guard
 *  3. TeamLeader rebind takeover without inheriting previous Team access options
 *  4. Team-scoped `/cot` on/off/status, default-off when `require_mention=false`,
 *     Team/Dispatcher isolation, restart persistence, and cleanup on close.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChannelCoreEvent,
  ChannelCorePort,
  ChannelEventSubscription,
  ChannelMcpCaller,
  DreamuxLogger,
  JsonValue,
} from '@excitedjs/dreamux-types';
import type { FeishuInboundEvent, Mention } from '@excitedjs/feishu-transport';

import {
  defaultDispatcherAccessState,
  type DispatcherAccessStateV3,
} from '../src/access/state.js';
import { createFeishuBot, type FeishuBot } from '../src/bot.js';
import { trustIntroducedBots } from '../src/chat-bots-store.js';
import {
  CHANNEL_REMINDER,
  UNMENTIONED_GROUP_CHANNEL_REMINDER,
} from '../src/feishu-submit.js';
import { DEFAULT_UNMENTIONED_DEBOUNCE_MS } from '../src/inbound/unmentioned-batcher.js';
import { FeishuChannelSession } from '../src/session/session.js';
import { createFeishuSessionMcp } from '../src/tools/session-mcp.js';
import { createFakeFeishuBot } from './helpers/fake-feishu-bot.js';
import {
  cotTerminal,
  cotTexts,
  createFakeCotClient,
  type FakeCotClient,
} from './helpers/fake-feishu-cot.js';
import { activity, message, teamState } from './helpers/feishu-cot-fixtures.js';
import { teamSummary } from './helpers/team-status.js';

vi.mock('../src/bot.js', () => ({ createFeishuBot: vi.fn() }));

const silentLog: DreamuxLogger = {
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
  trace: () => undefined,
  child: () => silentLog,
};

const tempDirs: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface RecordedSubmit {
  command: 'team.submit' | 'dispatcher.submit';
  teamName: string | null;
  text: string;
  reminder: string;
  attrs: Record<string, string>;
  sourceId: string;
}

async function createHarness(opts?: {
  stateDir?: string;
  attachmentCacheDir?: string;
  access?: DispatcherAccessStateV3;
  unmentionedCooldownMs?: number;
  cotReasoning?: boolean;
}) {
  const stateDir =
    opts?.stateDir ?? mkdtempSync(join(tmpdir(), 'dreamux-feishu-e2e-'));
  const attachmentCacheDir =
    opts?.attachmentCacheDir ??
    mkdtempSync(join(tmpdir(), 'dreamux-feishu-e2e-cache-'));
  if (opts?.stateDir === undefined) tempDirs.push(stateDir);
  if (opts?.attachmentCacheDir === undefined) tempDirs.push(attachmentCacheDir);

  if (opts?.access !== undefined) {
    await writeFile(
      join(stateDir, 'access.json'),
      JSON.stringify(opts.access),
      { mode: 0o600 },
    );
  }

  const bot = createFakeFeishuBot('feishu-e2e');
  const cot: FakeCotClient = createFakeCotClient();
  bot.setCot(cot);
  vi.mocked(createFeishuBot).mockReturnValueOnce(bot as unknown as FeishuBot);

  const session = new FeishuChannelSession({
    dispatcherId: 'disp-1',
    channelId: 'chan-1',
    appId: 'app-1',
    appSecret: '',
    stateDir,
    attachmentCacheDir,
    log: silentLog,
    cotReasoning: opts?.cotReasoning ?? false,
    ...(opts?.unmentionedCooldownMs !== undefined
      ? { unmentionedCooldownMs: opts.unmentionedCooldownMs }
      : {}),
  });

  const submits: RecordedSubmit[] = [];
  const createdTeams: string[] = [];
  const dissolvedTeams: string[] = [];
  const listeners: Array<(event: ChannelCoreEvent) => void> = [];
  const openTeams = new Set<string>(['team-a', 'team-b', 'team-c']);

  const port: ChannelCorePort = {
    invoke: {
      invoke: async (command, payload) => {
        const obj = (payload ?? {}) as Record<string, unknown>;
        if (command === 'team.dissolve') {
          dissolvedTeams.push(String(obj['team_name']));
          return {
            accepted: true,
            team_name: String(obj['team_name']),
            status: 'submitted',
          };
        }
        if (command === 'team.status') {
          const teamName = String(obj['team_name']);
          if (!openTeams.has(teamName)) {
            throw Object.assign(new Error(`Team ${teamName} not found`), {
              code: 'TEAM_NOT_FOUND',
            });
          }
          return JSON.parse(
            JSON.stringify(teamSummary(teamName, 'running')),
          ) as JsonValue;
        }
        if (command === 'team.create') {
          const name = `provisioned-${createdTeams.length + 1}`;
          createdTeams.push(name);
          openTeams.add(name);
          return JSON.parse(
            JSON.stringify(teamSummary(name, 'running')),
          ) as JsonValue;
        }
        if (command === 'team.submit' || command === 'dispatcher.submit') {
          submits.push({
            command,
            teamName:
              command === 'team.submit' ? String(obj['team_name']) : null,
            text: String(obj['text'] ?? ''),
            reminder: String(obj['reminder'] ?? ''),
            attrs: (obj['attrs'] ?? {}) as Record<string, string>,
            sourceId: String(obj['source_id'] ?? ''),
          });
          return { status: 'submitted', turn_id: `turn-${submits.length}` };
        }
        throw new Error(`unexpected command ${command}`);
      },
    },
    events: {
      subscribe(listener): ChannelEventSubscription {
        listeners.push(listener);
        return { unsubscribe: () => undefined };
      },
    },
  };

  await session.initialize(port);
  await session.start();

  const mcp = createFeishuSessionMcp(
    session.tools,
    session.extensions,
    session.lifecycle,
    silentLog,
  );

  const botMention = (): Mention => ({
    key: '@_user_1',
    name: 'Dreamux',
    id: { open_id: bot.botOpenId! },
  });

  async function invokeMcp(
    caller: ChannelMcpCaller,
    name: string,
    args: Readonly<Record<string, JsonValue>>,
  ) {
    return mcp.invoke(
      { name, arguments: args },
      { dispatcher_id: 'disp-1', channel_id: 'chan-1', caller },
    );
  }

  async function sendGroup(input: {
    chatId: string;
    text: string;
    senderId?: string;
    senderType?: 'user' | 'bot';
    mentioned?: boolean;
    threadId?: string;
    messageId?: string;
    mentions?: Mention[];
  }) {
    const mentioned = input.mentioned ?? false;
    const mentions = input.mentions ?? (mentioned ? [botMention()] : []);
    const rawText = mentioned ? `@_user_1 ${input.text}` : input.text;
    const event: FeishuInboundEvent = {
      messageId: input.messageId ?? `om_${Math.random().toString(36).slice(2)}`,
      chatId: input.chatId,
      chatType: 'group',
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      senderId: input.senderId ?? 'ou_stranger',
      senderType: input.senderType ?? 'user',
      senderName: 'Member',
      messageType: 'text',
      rawContent: JSON.stringify({ text: rawText }),
      text: rawText,
      resources: [],
      mentions,
      createTime: '1',
      raw: {},
    };
    await bot.inject(event);
    await session.lifecycle.drain();
  }

  async function flushTime(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
    await session.lifecycle.drain();
  }

  async function closeSession() {
    const closing = session.close();
    await vi.advanceTimersByTimeAsync(10_000);
    await closing;
  }

  function emitCore(event: ChannelCoreEvent) {
    for (const listener of listeners) listener(event);
  }

  return {
    stateDir,
    attachmentCacheDir,
    session,
    bot,
    cot,
    submits,
    createdTeams,
    dissolvedTeams,
    openTeams,
    invokeMcp,
    sendGroup,
    flushTime,
    closeSession,
    emitCore,
    botMention,
  };
}

const DISPATCHER: ChannelMcpCaller = { kind: 'dispatcher' };
const LEADER_A: ChannelMcpCaller = {
  kind: 'team_leader',
  team_name: 'team-a',
  leader_name: 'leader-a',
};
const LEADER_B: ChannelMcpCaller = {
  kind: 'team_leader',
  team_name: 'team-b',
  leader_name: 'leader-b',
};

describe('Feishu bind_channel trust_group, require_mention, batching, topic guard, and /cot', () => {
  it('binding alone never implies trust; trust_group: true lets ordinary humans interact without mutating access.json', async () => {
    const access: DispatcherAccessStateV3 = {
      ...defaultDispatcherAccessState(),
      dm_policy: 'allowlist',
      allow_users: ['ou_operator'],
      group: { policy: 'follow-user', allow_chats: [], require_mention: true },
    };
    const h = await createHarness({ access });
    const accessBefore = readFileSync(join(h.stateDir, 'access.json'), 'utf8');

    // Plain bind without trust_group: stranger human is dropped.
    const plain = await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_g1',
      team_name: 'team-a',
    });
    expect(plain.ok).toBe(true);
    await h.sendGroup({
      chatId: 'oc_g1',
      senderId: 'ou_stranger',
      text: 'hello',
      mentioned: true,
    });
    expect(h.submits).toHaveLength(0);

    // Explicit trust_group: true admits ordinary human without pairing/allow_users.
    const trusted = await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_g1',
      team_name: 'team-a',
      trust_group: true,
    });
    expect(trusted).toMatchObject({
      ok: true,
      value: {
        group_access: {
          trusted_group: true,
          require_mention: 'inherit',
          effective_require_mention: true,
        },
      },
    });
    await h.sendGroup({
      chatId: 'oc_g1',
      senderId: 'ou_stranger',
      text: 'now admitted',
      mentioned: true,
    });
    expect(h.submits).toHaveLength(1);
    expect(h.submits[0]!.teamName).toBe('team-a');
    expect(h.submits[0]!.reminder).toBe(CHANNEL_REMINDER);

    // /introduce still refuses non-allow_users members even in a trusted group.
    await h.sendGroup({
      chatId: 'oc_g1',
      senderId: 'ou_stranger',
      text: '/introduce @peer',
      mentioned: true,
      mentions: [
        h.botMention(),
        { key: '@_user_2', name: 'Peer', id: { open_id: 'ou_peer_bot' } },
      ],
    });
    // Delivered as ordinary text, NOT consumed as authorized /introduce.
    expect(h.submits).toHaveLength(2);
    expect(h.bot.sentMessages.some((m) => m.text.includes('Met 1 peer'))).toBe(
      false,
    );

    // access.json stays completely untouched on disk.
    expect(readFileSync(join(h.stateDir, 'access.json'), 'utf8')).toBe(
      accessBefore,
    );

    // trust_group: false revokes binding-level trust.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_g1',
      team_name: 'team-a',
      trust_group: false,
    });
    await h.sendGroup({
      chatId: 'oc_g1',
      senderId: 'ou_stranger',
      text: 'blocked again',
      mentioned: true,
    });
    expect(h.submits).toHaveLength(2);
    await h.closeSession();
  });

  it('refuses loosening when access.json group.policy is block without mutating routing', async () => {
    const h = await createHarness({
      access: {
        ...defaultDispatcherAccessState(),
        group: { policy: 'block', allow_chats: [], require_mention: true },
      },
    });
    const res = await h.invokeMcp(LEADER_A, 'bind_channel', {
      chat_id: 'oc_blocked',
      trust_group: true,
    });
    expect(res).toMatchObject({
      ok: false,
      message: expect.stringContaining('block'),
    });
    expect(h.session.routing.listBindings()).toEqual([]);

    const res2 = await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_blocked',
      team_name: 'team-a',
      require_mention: false,
    });
    expect(res2.ok).toBe(false);
    expect(h.session.routing.listBindings()).toEqual([]);
    await h.closeSession();
  });

  it('TeamLeader bind_channel supports self-takeover and resets omitted trust_group / require_mention to defaults', async () => {
    const h = await createHarness({
      access: {
        ...defaultDispatcherAccessState(),
        dm_policy: 'allowlist',
        allow_users: ['ou_operator'],
        group: {
          policy: 'follow-user',
          allow_chats: [],
          require_mention: true,
        },
      },
    });

    // Team A binds itself with trust_group: true and require_mention: false.
    const bindA = await h.invokeMcp(LEADER_A, 'bind_channel', {
      chat_id: 'oc_handover',
      trust_group: true,
      require_mention: false,
    });
    expect(bindA.ok).toBe(true);

    // Same-Team rebind omitting options preserves Team A's own settings.
    const rebindA = await h.invokeMcp(LEADER_A, 'bind_channel', {
      chat_id: 'oc_handover',
      display: 'Updated Label',
    });
    expect(rebindA.ok).toBe(true);
    expect(h.session.routing.groupAccessForChat('oc_handover')).toEqual({
      trustGroup: true,
      requireMention: false,
    });

    // Team B takes over oc_handover WITHOUT passing trust_group / require_mention.
    const bindB = await h.invokeMcp(LEADER_B, 'bind_channel', {
      chat_id: 'oc_handover',
    });
    expect(bindB).toMatchObject({
      ok: true,
      value: {
        team_name: 'team-b',
        previous_team_name: 'team-a',
      },
    });
    // Must NOT inherit Team A's trust_group or require_mention: false!
    expect(h.session.routing.groupAccessForChat('oc_handover')).toEqual({});

    // Stranger & unmentioned messages are now dropped; @-mentioned allowed operator reaches Team B.
    await h.sendGroup({
      chatId: 'oc_handover',
      senderId: 'ou_stranger',
      text: 'unmentioned stranger',
      mentioned: false,
    });
    await h.sendGroup({
      chatId: 'oc_handover',
      senderId: 'ou_stranger',
      text: 'mentioned stranger',
      mentioned: true,
    });
    await h.flushTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(h.submits).toHaveLength(0);

    await h.sendGroup({
      chatId: 'oc_handover',
      senderId: 'ou_operator',
      text: 'mentioned operator',
      mentioned: true,
    });
    expect(h.submits).toHaveLength(1);
    expect(h.submits[0]!.teamName).toBe('team-b');
    await h.closeSession();
  });

  it('aggregates unmentioned messages with UNMENTIONED_GROUP_CHANNEL_REMINDER, drains on @mention, and enforces peer-bot & slash-command @mention', async () => {
    const h = await createHarness({
      access: {
        ...defaultDispatcherAccessState(),
        allow_users: ['ou_operator'],
        group: {
          policy: 'follow-user',
          allow_chats: [],
          require_mention: true,
        },
      },
      unmentionedCooldownMs: 60_000,
    });
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_free',
      team_name: 'team-a',
      trust_group: true,
      require_mention: false,
    });
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_strict',
      team_name: 'team-b',
      trust_group: true,
    });
    await trustIntroducedBots(h.session.tools.chatBotsStore, 'oc_free', [
      { openId: 'ou_peer_bot', name: 'Peer' },
    ]);

    // Other group still requires @mention.
    await h.sendGroup({
      chatId: 'oc_strict',
      senderId: 'ou_stranger',
      text: 'ignored in strict group',
      mentioned: false,
    });

    // Peer bot without @mention is still dropped even with require_mention: false.
    await h.sendGroup({
      chatId: 'oc_free',
      senderId: 'ou_peer_bot',
      senderType: 'bot',
      text: 'bot without mention',
      mentioned: false,
    });

    // Two unmentioned human messages (including an unmentioned /cot that must NOT run as a command).
    await h.sendGroup({
      chatId: 'oc_free',
      senderId: 'ou_stranger',
      messageId: 'om_u1',
      text: 'casual msg 1',
      mentioned: false,
    });
    await h.sendGroup({
      chatId: 'oc_free',
      senderId: 'ou_stranger',
      messageId: 'om_u2',
      text: '/cot on',
      mentioned: false,
    });
    expect(h.submits).toHaveLength(0);

    await h.flushTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(h.submits).toHaveLength(1);
    expect(h.submits[0]!.teamName).toBe('team-a');
    expect(h.submits[0]!.reminder).toBe(UNMENTIONED_GROUP_CHANNEL_REMINDER);
    expect(h.submits[0]!.attrs['batched_messages']).toBe('2');
    expect(h.submits[0]!.text).toContain('casual msg 1');
    expect(h.submits[0]!.text).toContain('/cot on');
    // Unmentioned /cot must NOT have flipped team-a's COT preference.
    expect(h.session.routing.cotPreference('team-a')).toBeUndefined();

    // During cooldown, buffer another unmentioned message, then send an @-mentioned message:
    // the @-mentioned message drains the buffered message immediately into <recent-group-messages>.
    await h.sendGroup({
      chatId: 'oc_free',
      senderId: 'ou_stranger',
      messageId: 'om_u3',
      text: 'context before mention',
      mentioned: false,
    });
    await h.sendGroup({
      chatId: 'oc_free',
      senderId: 'ou_stranger',
      messageId: 'om_m1',
      text: 'please check this',
      mentioned: true,
    });
    expect(h.submits).toHaveLength(2);
    expect(h.submits[1]!.reminder).toBe(CHANNEL_REMINDER);
    expect(h.submits[1]!.text).toContain('<recent-group-messages>');
    expect(h.submits[1]!.text).toContain('context before mention');
    expect(h.submits[1]!.text).toContain('please check this');

    // Cooldown expires with no duplicate flush.
    await h.flushTime(60_000);
    expect(h.submits).toHaveLength(2);
    await h.closeSession();
  });

  it('Option A topic-group guard: drops unmentioned messages in unbound topics, batches bound topics per thread', async () => {
    const h = await createHarness({
      access: {
        ...defaultDispatcherAccessState(),
        allow_users: ['ou_operator'],
        group: {
          policy: 'follow-user',
          allow_chats: ['oc_space'],
          require_mention: false,
        },
      },
    });
    h.bot.setChatMode('oc_space', 'topic');
    await h.session.routing.bindSpace({
      spaceName: 'eng',
      containerChatId: 'oc_space',
      display: null,
      leaderAgentRuntime: 'codex',
      identity: null,
      repo: null,
    });

    // Unmentioned message in an unbound Collaboration Space topic is dropped: no provisioning, no Dispatcher flood.
    await h.sendGroup({
      chatId: 'oc_space',
      threadId: 'omt_unbound',
      senderId: 'ou_operator',
      text: 'casual topic chat',
      mentioned: false,
    });
    await h.flushTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(h.createdTeams).toEqual([]);
    expect(h.submits).toHaveLength(0);

    // @-mentioned message in that unbound topic still provisions a Team normally.
    await h.sendGroup({
      chatId: 'oc_space',
      threadId: 'omt_unbound',
      senderId: 'ou_operator',
      text: 'start working',
      mentioned: true,
    });
    expect(h.createdTeams).toEqual(['provisioned-1']);
    expect(h.submits).toHaveLength(1);
    expect(h.submits[0]!.teamName).toBe('provisioned-1');

    // Now that omt_unbound IS bound to provisioned-1, unmentioned messages in it batch & deliver to provisioned-1!
    await h.sendGroup({
      chatId: 'oc_space',
      threadId: 'omt_unbound',
      senderId: 'ou_operator',
      text: 'follow-up without mention',
      mentioned: false,
    });
    await h.flushTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(h.submits).toHaveLength(2);
    expect(h.submits[1]!.teamName).toBe('provisioned-1');
    expect(h.submits[1]!.reminder).toBe(UNMENTIONED_GROUP_CHANNEL_REMINDER);
    await h.closeSession();
  });

  it('Team-scoped /cot defaults off for require_mention: false, isolates Teams & Dispatcher, persists across restart, and cleans up on close', async () => {
    const access: DispatcherAccessStateV3 = {
      ...defaultDispatcherAccessState(),
      allow_users: ['ou_operator'],
      group: { policy: 'follow-user', allow_chats: [], require_mention: true },
    };
    const h = await createHarness({ access, cotReasoning: false });

    // Bind team-a with require_mention: false (COT defaults OFF), team-b with default mention (COT defaults ON).
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_a',
      team_name: 'team-a',
      trust_group: true,
      require_mention: false,
    });
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_b',
      team_name: 'team-b',
      trust_group: true,
    });

    // /cot in oc_a reports default-off.
    await h.sendGroup({
      chatId: 'oc_a',
      senderId: 'ou_operator',
      text: '/cot',
      mentioned: true,
    });
    expect(h.bot.sentMessages.at(-1)?.text).toContain(
      'currently off (default when require_mention is false',
    );

    // Inbound to team-a opens NO COT card; inbound to team-b DOES open a COT card.
    await h.sendGroup({
      chatId: 'oc_a',
      senderId: 'ou_operator',
      messageId: 'om_a1',
      text: 'hi team a',
      mentioned: true,
    });
    await h.sendGroup({
      chatId: 'oc_b',
      senderId: 'ou_operator',
      messageId: 'om_b1',
      text: 'hi team b',
      mentioned: true,
    });
    await h.flushTime(1_000);
    expect(h.cot.cards.filter((c) => c.chatId === 'oc_a')).toHaveLength(0);
    expect(h.cot.cards.filter((c) => c.chatId === 'oc_b')).toHaveLength(1);

    // /cot off in oc_b closes team-b's active card cleanly; team-a /cot on enables team-a only.
    await h.sendGroup({
      chatId: 'oc_b',
      senderId: 'ou_operator',
      text: '/cot off',
      mentioned: true,
    });
    await h.flushTime(1_000);
    expect(h.bot.sentMessages.at(-1)?.text).toBe(
      'COT cards for Team "team-b" are now off.',
    );
    expect(cotTerminal(h.cot.cards[0]!)).toBe('done');

    await h.sendGroup({
      chatId: 'oc_a',
      senderId: 'ou_operator',
      text: '/cot on',
      mentioned: true,
    });
    expect(h.bot.sentMessages.at(-1)?.text).toBe(
      'COT cards for Team "team-a" are now on.',
    );

    // Team A emits COT cards (and respects cotReasoning: false); Team B stays silent; Dispatcher still emits COT.
    await h.sendGroup({
      chatId: 'oc_a',
      senderId: 'ou_operator',
      messageId: 'om_a2',
      text: 'work now',
      mentioned: true,
    });
    const teamARecipient = {
      teammateName: 'leader-a',
      role: 'team_leader' as const,
      teamName: 'team-a',
    };
    h.emitCore(
      activity(teamARecipient, {
        kind: 'assistant.reasoning',
        id: 'r1',
        partIndex: 0,
        text: 'private reasoning must stay hidden',
        status: 'completed',
        occurredAt: Date.now(),
      }),
    );
    h.emitCore(message(teamARecipient, 'public update from team-a'));
    await h.sendGroup({
      chatId: 'oc_b',
      senderId: 'ou_operator',
      messageId: 'om_b2',
      text: 'still silent for cot',
      mentioned: true,
    });
    await h.sendGroup({
      chatId: 'oc_unbound',
      senderId: 'ou_operator',
      messageId: 'om_d1',
      text: 'dispatcher still gets cot',
      mentioned: true,
    });
    await h.flushTime(1_000);

    const aCards = h.cot.cards.filter((c) => c.chatId === 'oc_a');
    expect(aCards).toHaveLength(1);
    expect(cotTexts(aCards[0]!)).toContain('public update from team-a');
    expect(cotTexts(aCards[0]!).join(' ')).not.toContain('private reasoning');
    expect(h.cot.cards.filter((c) => c.chatId === 'oc_b')).toHaveLength(1); // no new card for team-b
    expect(h.cot.cards.filter((c) => c.chatId === 'oc_unbound')).toHaveLength(
      1,
    );

    // Final reply tool works unaffected for team-b even with COT off.
    const replyRes = await h.invokeMcp(LEADER_B, 'reply', {
      chat_id: 'oc_b',
      text: 'final answer from team-b',
    });
    expect(replyRes.ok).toBe(true);

    const savedStateDir = h.stateDir;
    const savedCacheDir = h.attachmentCacheDir;
    await h.closeSession();

    // Restart session against same stateDir: explicit /cot preferences & binding overrides survive restart!
    const h2 = await createHarness({
      stateDir: savedStateDir,
      attachmentCacheDir: savedCacheDir,
    });
    expect(h2.session.routing.cotPreference('team-a')).toBe(true);
    expect(h2.session.routing.cotPreference('team-b')).toBe(false);
    expect(h2.session.routing.groupAccessForChat('oc_a')).toEqual({
      trustGroup: true,
      requireMention: false,
    });

    // Dissolving team-a cleans up its cot_preferences and binding overrides.
    h2.emitCore(teamState('team-a', 'leader-a', 'closed'));
    await h2.session.routing.close();
    await h2.closeSession();

    const h3 = await createHarness({
      stateDir: savedStateDir,
      attachmentCacheDir: savedCacheDir,
    });
    expect(h3.session.routing.cotPreference('team-a')).toBeUndefined();
    expect(h3.session.routing.groupAccessForChat('oc_a')).toEqual({});
    expect(h3.session.routing.cotPreference('team-b')).toBe(false);
    await h3.closeSession();
  });

  it('covers unbind cleanup, /bind handover reset, whole-group-inherited topic batching, unauthorized /cot drop, and card click admission in trust_group chats', async () => {
    const access: DispatcherAccessStateV3 = {
      ...defaultDispatcherAccessState(),
      dm_policy: 'allowlist',
      allow_users: ['ou_operator'],
      group: {
        policy: 'follow-user',
        allow_chats: ['oc_manual'],
        require_mention: true,
      },
    };
    const h = await createHarness({ access });

    // Bind oc_topic_parent whole-group with trust_group: true & require_mention: false.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_topic_parent',
      team_name: 'team-a',
      trust_group: true,
      require_mention: false,
    });
    h.bot.setChatMode('oc_topic_parent', 'topic');

    // Topics inheriting the whole-group binding batch independently per (chat_id, thread_id).
    await h.sendGroup({
      chatId: 'oc_topic_parent',
      threadId: 'omt_1',
      senderId: 'ou_stranger',
      text: 'topic one unmentioned',
      mentioned: false,
    });
    await h.sendGroup({
      chatId: 'oc_topic_parent',
      threadId: 'omt_2',
      senderId: 'ou_stranger',
      text: 'topic two unmentioned',
      mentioned: false,
    });
    await h.flushTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(h.submits).toHaveLength(2);
    expect(h.submits.map((s) => s.attrs['thread_id']).sort()).toEqual([
      'omt_1',
      'omt_2',
    ]);
    expect(
      h.submits.every((s) => s.reminder === UNMENTIONED_GROUP_CHANNEL_REMINDER),
    ).toBe(true);

    // Card click from ordinary human in trust_group chat is admitted (not refused by access gate).
    const askRes = await h.invokeMcp(LEADER_A, 'ask_user_question', {
      chat_id: 'oc_topic_parent',
      questions: [
        {
          header: 'Pick',
          question: 'Continue?',
          options: [
            { label: 'Yes', description: 'Continue' },
            { label: 'No', description: 'Stop' },
          ],
        },
      ],
    });
    expect(askRes.ok).toBe(true);
    const cardSent = h.bot.sentCards.at(-1);
    expect(cardSent).toBeDefined();
    const requestId =
      askRes.ok && typeof askRes.value === 'object' && askRes.value !== null
        ? String((askRes.value as Record<string, unknown>)['request_id'])
        : '';
    const clickRes = await h.bot.injectCardAction({
      operatorOpenId: 'ou_stranger',
      openChatId: 'oc_topic_parent',
      openMessageId: cardSent!.messageIds[0]!,
      actionValue: {
        dreamux_action: 'ask_user_select',
        request_id: requestId,
        q_idx: '0',
        opt_idx: '0',
      },
      raw: {},
    });
    expect(JSON.stringify(clickRes)).not.toContain('你没有权限操作这张卡片');

    // /bind handover to team-b resets binding overrides to defaults (stranger dropped, mention required).
    await h.sendGroup({
      chatId: 'oc_topic_parent',
      senderId: 'ou_operator',
      text: '/bind team-b',
      mentioned: true,
    });
    expect(h.session.routing.groupAccessForChat('oc_topic_parent')).toEqual({});

    // Unauthorized stranger cannot execute /cot off in an untrusted group.
    await h.sendGroup({
      chatId: 'oc_topic_parent',
      senderId: 'ou_stranger',
      text: '/cot off',
      mentioned: true,
    });
    expect(h.session.routing.cotPreference('team-b')).toBeUndefined();

    // Unbinding oc_manual clears binding overrides while leaving manual access.json allow_chats intact.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_manual',
      team_name: 'team-c',
      require_mention: false,
    });
    expect(h.session.routing.groupAccessForChat('oc_manual')).toEqual({
      requireMention: false,
    });
    await h.invokeMcp(DISPATCHER, 'unbind_channel', { chat_id: 'oc_manual' });
    expect(h.session.routing.groupAccessForChat('oc_manual')).toEqual({});
    // Manual allow_chats still admits stranger when @-mentioned (reaches Dispatcher).
    await h.sendGroup({
      chatId: 'oc_manual',
      senderId: 'ou_stranger',
      text: 'still manually trusted',
      mentioned: true,
    });
    expect(h.submits.at(-1)?.command).toBe('dispatcher.submit');
    await h.closeSession();
  });

  it('re-checks authorization on rebind/unbind across buffered flush, pending getChatMode /dissolve, pending enrichment, XML-escaped char cap, and mixed multi-group COT', async () => {
    const access: DispatcherAccessStateV3 = {
      ...defaultDispatcherAccessState(),
      dm_policy: 'allowlist',
      allow_users: ['ou_operator'],
      group: { policy: 'follow-user', allow_chats: [], require_mention: true },
    };
    const h = await createHarness({ access });

    // 1. Buffered unmentioned stranger under team-a (trust_group + require_mention=false),
    // then team-b takes over without options BEFORE 5s flush -> nothing reaches team-b or Dispatcher.
    await h.invokeMcp(LEADER_A, 'bind_channel', {
      chat_id: 'oc_flush_race',
      trust_group: true,
      require_mention: false,
    });
    await h.sendGroup({
      chatId: 'oc_flush_race',
      senderId: 'ou_stranger',
      text: 'buffered under team-a',
      mentioned: false,
    });
    await h.invokeMcp(LEADER_B, 'bind_channel', { chat_id: 'oc_flush_race' });
    await h.flushTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(h.submits).toHaveLength(0);

    // 2. Stranger admitted solely by team-a trust_group sends mentioned /dissolve in an inherited topic
    // while getChatMode is pending; group switches to team-b without trust_group before lookup finishes.
    await h.invokeMcp(LEADER_A, 'bind_channel', {
      chat_id: 'oc_toctou_cmd',
      trust_group: true,
    });
    let resolveChatMode!: (mode: 'topic' | 'group' | undefined) => void;
    h.bot.getChatMode = () =>
      new Promise((resolve) => {
        resolveChatMode = resolve;
      });
    const dissolveInject = h.bot.inject({
      messageId: 'om_toctou_dissolve',
      chatId: 'oc_toctou_cmd',
      chatType: 'group',
      threadId: 'omt_inherited',
      senderId: 'ou_stranger',
      senderType: 'user',
      senderName: 'Stranger',
      messageType: 'text',
      rawContent: JSON.stringify({ text: '@_user_1 /dissolve' }),
      text: '@_user_1 /dissolve',
      resources: [],
      mentions: [h.botMention()],
      createTime: '1',
      raw: {},
    });
    // Wait a microtask so onMessage passes arrival gate and suspends on getChatMode.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await h.invokeMcp(LEADER_B, 'bind_channel', { chat_id: 'oc_toctou_cmd' });
    resolveChatMode('topic');
    await dissolveInject;
    await h.session.lifecycle.drain();
    expect(h.dissolvedTeams).toEqual([]);

    // 3. Rendered char cap after XML escaping: two 6,000-'&' messages expand to >30,000 chars each,
    // so only the latest survives with <omitted count="1" />.
    h.bot.getChatMode = async () => 'group';
    await h.invokeMcp(LEADER_A, 'bind_channel', {
      chat_id: 'oc_amp_cap',
      trust_group: true,
      require_mention: false,
    });
    await h.sendGroup({
      chatId: 'oc_amp_cap',
      senderId: 'ou_stranger',
      messageId: 'om_amp1',
      text: '&'.repeat(6_000),
      mentioned: false,
    });
    await h.sendGroup({
      chatId: 'oc_amp_cap',
      senderId: 'ou_stranger',
      messageId: 'om_amp2',
      text: '&'.repeat(6_000),
      mentioned: false,
    });
    await h.flushTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(h.submits).toHaveLength(1);
    expect(h.submits[0]!.attrs['batched_messages']).toBe('1');
    expect(h.submits[0]!.text).toContain('<omitted count="1" />');
    expect(h.submits[0]!.text).not.toContain('om_amp1');

    // 4. Mixed multi-group Team: team-c bound to BOTH a require_mention:false group AND an ordinary group
    // has COT uniformly OFF across both groups (no unfinishable receipt card opened).
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_mix_no_mention',
      team_name: 'team-c',
      trust_group: true,
      require_mention: false,
    });
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_mix_normal',
      team_name: 'team-c',
      trust_group: true,
    });
    await h.sendGroup({
      chatId: 'oc_mix_normal',
      senderId: 'ou_operator',
      messageId: 'om_mix_1',
      text: 'hello in ordinary group',
      mentioned: true,
    });
    await h.flushTime(1_000);
    expect(
      h.cot.cards.filter((c) => c.chatId === 'oc_mix_normal'),
    ).toHaveLength(0);
    await h.closeSession();
  });
});

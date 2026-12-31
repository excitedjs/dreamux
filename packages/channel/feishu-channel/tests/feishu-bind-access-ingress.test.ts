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
import {
  IN_PROGRESS_REACTION_EMOJI,
  RECEIVED_REACTION_EMOJI,
} from '../src/inbound/reactions.js';
import {
  DEFAULT_UNMENTIONED_DEBOUNCE_MS,
  DEFAULT_UNMENTIONED_MAX_CHARS,
} from '../src/inbound/unmentioned-batcher.js';
import { FeishuChannelSession } from '../src/session/session.js';
import { createFeishuSessionMcp } from '../src/tools/session-mcp.js';
import { createFakeFeishuBot } from './helpers/fake-feishu-bot.js';
import {
  cotTerminal,
  createFakeCotClient,
  type FakeCotClient,
} from './helpers/fake-feishu-cot.js';
import {
  activity,
  input,
  message,
  teamState,
} from './helpers/feishu-cot-fixtures.js';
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

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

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
  onTeamSubmit?: (
    teamName: string,
    payload: Record<string, unknown>,
  ) => Promise<JsonValue | undefined>;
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
          if (command === 'team.submit' && opts?.onTeamSubmit !== undefined) {
            const custom = await opts.onTeamSubmit(
              String(obj['team_name']),
              obj,
            );
            if (custom !== undefined) return custom;
          }
          const teamName =
            command === 'team.submit' ? String(obj['team_name']) : null;
          const sourceId = String(obj['source_id'] ?? '');
          const text = String(obj['text'] ?? '');
          submits.push({
            command,
            teamName,
            text,
            reminder: String(obj['reminder'] ?? ''),
            attrs: (obj['attrs'] ?? {}) as Record<string, string>,
            sourceId,
          });
          const inputEvent: ChannelCoreEvent = {
            schemaVersion: 1,
            kind: 'teammate.input',
            occurredAt: Date.now(),
            teammateName:
              teamName === null ? 'dispatcher' : `${teamName}-leader`,
            role: teamName === null ? 'dispatcher' : 'team_leader',
            teamName,
            source: 'feishu',
            sourceId: sourceId === '' ? null : sourceId,
            content: text,
            notice: null,
          };
          for (const listener of listeners) {
            await listener(inputEvent);
          }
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

  async function sendDm(input: {
    chatId: string;
    text: string;
    senderId?: string;
    messageId?: string;
  }) {
    const event: FeishuInboundEvent = {
      messageId: input.messageId ?? `om_${Math.random().toString(36).slice(2)}`,
      chatId: input.chatId,
      chatType: 'p2p',
      senderId: input.senderId ?? 'ou_operator',
      senderType: 'user',
      senderName: 'Operator',
      messageType: 'text',
      rawContent: JSON.stringify({ text: input.text }),
      text: input.text,
      resources: [],
      mentions: [],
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
    sendDm,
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

  it('Team-scoped /cot defaults off for trust_group or require_mention: false and verbose otherwise, switches freely between off/on/verbose, persists across restart, and cleans up on close', async () => {
    const access: DispatcherAccessStateV3 = {
      ...defaultDispatcherAccessState(),
      allow_users: ['ou_operator'],
      group: { policy: 'follow-user', allow_chats: [], require_mention: true },
    };
    const h = await createHarness({ access, cotReasoning: false });

    // Bind team-a with trust_group + require_mention: false (COT defaults OFF),
    // team-b in an ordinary private group (COT defaults VERBOSE).
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_a',
      team_name: 'team-a',
      trust_group: true,
      require_mention: false,
    });
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_b',
      team_name: 'team-b',
    });

    // /cot in oc_a reports default-off; /cot in oc_b reports default verbose.
    await h.sendGroup({
      chatId: 'oc_a',
      senderId: 'ou_operator',
      text: '/cot',
      mentioned: true,
    });
    expect(h.bot.sentMessages.at(-1)?.text).toContain(
      'currently off (default when trust_group is true or require_mention is false',
    );
    await h.sendGroup({
      chatId: 'oc_b',
      senderId: 'ou_operator',
      text: '/cot',
      mentioned: true,
    });
    expect(h.bot.sentMessages.at(-1)?.text).toBe(
      'COT mode for Team "team-b" is currently verbose (default).',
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

    // /cot off in oc_b closes team-b's active card cleanly; team-a /cot on enables brief mode for team-a only.
    await h.sendGroup({
      chatId: 'oc_b',
      senderId: 'ou_operator',
      text: '/cot off',
      mentioned: true,
    });
    await h.flushTime(1_000);
    expect(h.bot.sentMessages.at(-1)?.text).toBe(
      'COT mode for Team "team-b" is now off.',
    );
    expect(cotTerminal(h.cot.cards[0]!)).toBe('done');

    await h.sendGroup({
      chatId: 'oc_a',
      senderId: 'ou_operator',
      text: '/cot on',
      mentioned: true,
    });
    expect(h.bot.sentMessages.at(-1)?.text).toBe(
      'COT mode for Team "team-a" is now on.',
    );

    // Team A emits allowlisted brief (`on`) COT cards; Team B stays silent; Dispatcher still emits COT.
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
    h.emitCore(
      activity(teamARecipient, {
        kind: 'tool.call',
        id: 'tc-1',
        toolName: 'Read',
        action: 'read',
        status: 'started',
        summary: 'SYNTH_INTERNAL_PATH_ONLY',
        invocation: null,
        arguments: null,
        items: [],
        result: null,
        error: null,
        occurredAt: Date.now(),
      }),
    );
    h.emitCore(
      activity(teamARecipient, {
        kind: 'tool.call',
        id: 'tc-1',
        toolName: 'Read',
        action: 'read',
        status: 'completed',
        summary: 'SYNTH_INTERNAL_PATH_ONLY',
        invocation: null,
        arguments: null,
        items: [],
        result: 'SYNTH_TOOL_OUTPUT_ONLY',
        error: null,
        occurredAt: Date.now(),
      }),
    );
    h.emitCore(message(teamARecipient, 'SYNTH_INTERNAL_ASSISTANT_TEXT'));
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
    const aSerialized = JSON.stringify(aCards[0]!.events);
    expect(aSerialized).toContain('"toolCallName":"Read"');
    expect(aSerialized).toContain('"text":"Completed"');
    expect(aSerialized).not.toContain('private reasoning');
    expect(aSerialized).not.toContain('SYNTH_INTERNAL_PATH_ONLY');
    expect(aSerialized).not.toContain('SYNTH_TOOL_OUTPUT_ONLY');
    expect(aSerialized).not.toContain('SYNTH_INTERNAL_ASSISTANT_TEXT');
    expect(h.cot.cards.filter((c) => c.chatId === 'oc_b')).toHaveLength(1); // no new card for team-b
    expect(h.cot.cards.filter((c) => c.chatId === 'oc_unbound')).toHaveLength(
      1,
    );

    // Team A can manually upgrade to `/cot verbose` mid-turn even with trust_group + require_mention: false,
    // retaining the existing anchor so subsequent activity opens a fresh verbose card under om_a2!
    await h.sendGroup({
      chatId: 'oc_a',
      senderId: 'ou_operator',
      text: '/cot verbose',
      mentioned: true,
    });
    expect(h.bot.sentMessages.at(-1)?.text).toBe(
      'COT mode for Team "team-a" is now verbose.',
    );
    h.emitCore(message(teamARecipient, 'SYNTH_VERBOSE_ASSISTANT_VISIBLE'));
    h.emitCore(
      activity(teamARecipient, {
        kind: 'tool.call',
        id: 'tc-2',
        toolName: 'Read',
        action: 'read',
        status: 'started',
        summary: 'SYNTH_VERBOSE_PATH_VISIBLE',
        invocation: null,
        arguments: null,
        items: [],
        result: null,
        error: null,
        occurredAt: Date.now(),
      }),
    );
    await h.flushTime(1_000);
    const aVerboseCard = h.cot.cards.filter((c) => c.chatId === 'oc_a').at(-1)!;
    expect(aVerboseCard.originMessageId).toBe('om_a2');
    const aVerboseSerialized = JSON.stringify(aVerboseCard.events);
    expect(aVerboseSerialized).toContain('SYNTH_VERBOSE_ASSISTANT_VISIBLE');
    expect(aVerboseSerialized).toContain('SYNTH_VERBOSE_PATH_VISIBLE');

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
    expect(h2.session.routing.cotPreference('team-a')).toBe('verbose');
    expect(h2.session.routing.cotPreference('team-b')).toBe('off');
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
    expect(h3.session.routing.cotPreference('team-b')).toBe('off');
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
        dreamux_action: 'ask_user_pick',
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
    expect(h.submits[0]!.text.length).toBeLessThanOrEqual(
      DEFAULT_UNMENTIONED_MAX_CHARS,
    );

    // 4. Mixed multi-group Team: team-c bound to BOTH a require_mention:false group AND an ordinary private group
    // (no trust_group) has COT uniformly OFF across both groups (Team-scoped default_off).
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_mix_no_mention',
      team_name: 'team-c',
      trust_group: true,
      require_mention: false,
    });
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_mix_normal',
      team_name: 'team-c',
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

  it('preserves topic ownership and isolates another Team’s exact topics from parent-group overrides and COT defaults', async () => {
    const access: DispatcherAccessStateV3 = {
      ...defaultDispatcherAccessState(),
      dm_policy: 'allowlist',
      allow_users: ['ou_operator'],
      group: { policy: 'follow-user', allow_chats: [], require_mention: true },
    };
    const h = await createHarness({ access });
    h.bot.setChatMode('oc_mixed', 'topic');

    // Team A owns exact topic omt_a; Team B cannot steal omt_a via TeamLeader bind_channel.
    expect(
      (
        await h.invokeMcp(LEADER_A, 'bind_channel', {
          chat_id: 'oc_mixed',
          thread_id: 'omt_a',
        })
      ).ok,
    ).toBe(true);
    const stealExact = await h.invokeMcp(LEADER_B, 'bind_channel', {
      chat_id: 'oc_mixed',
      thread_id: 'omt_a',
    });
    expect(stealExact).toMatchObject({
      ok: false,
      message: expect.stringContaining('already routed to another Team'),
    });

    // TeamLeader B cannot set whole-group groupAccess while Team A owns an exact topic in oc_mixed.
    const conflictAccess = await h.invokeMcp(LEADER_B, 'bind_channel', {
      chat_id: 'oc_mixed',
      trust_group: true,
      require_mention: false,
    });
    expect(conflictAccess).toMatchObject({
      ok: false,
      message: expect.stringContaining('topic bindings owned by another Team'),
    });

    // Team A owns whole-group oc_parent_own; TeamLeader B cannot shadow an inherited topic in it.
    expect(
      (
        await h.invokeMcp(LEADER_A, 'bind_channel', {
          chat_id: 'oc_parent_own',
        })
      ).ok,
    ).toBe(true);
    const shadowInherited = await h.invokeMcp(LEADER_B, 'bind_channel', {
      chat_id: 'oc_parent_own',
      thread_id: 'omt_shadow',
    });
    expect(shadowInherited).toMatchObject({
      ok: false,
      message: expect.stringContaining('already routed to another Team'),
    });

    // Even when Dispatcher binds parent oc_mixed to Team B with trust_group=true + require_mention=false,
    // Team A's exact topic omt_a stays completely isolated (access, mention, card click, and COT).
    expect(
      (
        await h.invokeMcp(DISPATCHER, 'bind_channel', {
          chat_id: 'oc_mixed',
          team_name: 'team-b',
          trust_group: true,
          require_mention: false,
        })
      ).ok,
    ).toBe(true);

    // Stranger in Team A's exact topic is dropped (parent trust_group does not bleed).
    await h.sendGroup({
      chatId: 'oc_mixed',
      threadId: 'omt_a',
      senderId: 'ou_stranger',
      text: 'stranger in exact topic',
      mentioned: true,
    });
    // Unmentioned operator in Team A's exact topic is dropped (parent require_mention=false does not bleed).
    await h.sendGroup({
      chatId: 'oc_mixed',
      threadId: 'omt_a',
      senderId: 'ou_operator',
      text: 'unmentioned in exact topic',
      mentioned: false,
    });
    await h.flushTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(h.submits).toHaveLength(0);

    // Team A's COT stays ON (not flipped off by Team B's parent require_mention=false).
    await h.sendGroup({
      chatId: 'oc_mixed',
      threadId: 'omt_a',
      senderId: 'ou_operator',
      messageId: 'om_topic_a_1',
      text: 'hello team a in exact topic',
      mentioned: true,
    });
    await h.flushTime(1_000);
    expect(h.submits).toHaveLength(1);
    expect(h.submits[0]!.teamName).toBe('team-a');
    expect(h.cot.cards.filter((c) => c.chatId === 'oc_mixed')).toHaveLength(1);

    // Stranger clicking a card located inside Team A's exact topic is refused.
    h.bot.readMessage = async ({ messageId }) => ({
      items: [
        {
          messageId,
          chatId: 'oc_mixed',
          threadId: 'omt_a',
          senderId: 'ou_bot',
          senderType: 'app',
          messageType: 'interactive',
          content: '{}',
          deleted: false,
          malformed: false,
          mentions: [],
          createTime: '1',
          raw: {},
        },
      ],
    });
    const askRes = await h.invokeMcp(LEADER_A, 'ask_user_question', {
      chat_id: 'oc_mixed',
      message_id: 'om_topic_a_1',
      questions: [
        {
          header: 'Pick',
          question: 'Confirm?',
          options: [
            { label: 'Yes', description: 'Yes' },
            { label: 'No', description: 'No' },
          ],
        },
      ],
    });
    expect(askRes.ok).toBe(true);
    const requestId =
      askRes.ok && typeof askRes.value === 'object' && askRes.value !== null
        ? String((askRes.value as Record<string, unknown>)['request_id'])
        : '';
    const clickRefused = await h.bot.injectCardAction({
      operatorOpenId: 'ou_stranger',
      openChatId: 'oc_mixed',
      openMessageId: 'om_card_in_topic_a',
      actionValue: {
        dreamux_action: 'ask_user_pick',
        request_id: requestId,
        q_idx: '0',
        opt_idx: '0',
      },
      raw: {},
    });
    expect(JSON.stringify(clickRefused)).toContain('你没有权限操作这张卡片');
    await h.closeSession();
  });

  it('serializes in-flight unmentioned flushes with arriving @-mentions (no lost messages, no racing double-submit) and re-checks route/auth across learnTopicRoot and strict /bind flags', async () => {
    const access: DispatcherAccessStateV3 = {
      ...defaultDispatcherAccessState(),
      dm_policy: 'allowlist',
      allow_users: ['ou_operator'],
      group: { policy: 'follow-user', allow_chats: [], require_mention: true },
    };
    const h = await createHarness({ access, unmentionedCooldownMs: 0 });

    // 1. In-flight unmentioned batch paused during enrichment while @-mention arrives:
    // batch completes first (no lost messages!) and @-mention submits second (in order!).
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_inflight',
      team_name: 'team-a',
      trust_group: true,
      require_mention: false,
    });
    let releaseLookup!: (name: string) => void;
    const lookupStarted = deferred();
    let lookupCount = 0;
    h.bot.resolveUserName = () => {
      lookupCount += 1;
      if (lookupCount === 1) {
        lookupStarted.resolve();
        return new Promise((resolve) => {
          releaseLookup = resolve;
        });
      }
      return Promise.resolve('User');
    };
    await h.bot.inject({
      messageId: 'om_u1',
      chatId: 'oc_inflight',
      chatType: 'group',
      senderId: 'ou_stranger',
      senderType: 'user',
      senderName: '',
      messageType: 'text',
      rawContent: JSON.stringify({ text: 'unmentioned context line' }),
      text: 'unmentioned context line',
      resources: [],
      mentions: [],
      createTime: '1',
      raw: {},
    });
    await h.session.lifecycle.drain();
    // Fire timer -> batch starts and suspends inside resolveUserName.
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    await lookupStarted.promise;
    expect(lookupCount).toBe(1);

    // @-mention arrives while batch is in flight!
    await h.bot.inject({
      messageId: 'om_m1',
      chatId: 'oc_inflight',
      chatType: 'group',
      senderId: 'ou_stranger',
      senderType: 'user',
      senderName: 'Member',
      messageType: 'text',
      rawContent: JSON.stringify({ text: '@_user_1 please answer now' }),
      text: '@_user_1 please answer now',
      resources: [],
      mentions: [h.botMention()],
      createTime: '2',
      raw: {},
    });
    await Promise.resolve();
    await Promise.resolve();
    // Neither has submitted out of order while batch is still in flight.
    expect(h.submits).toHaveLength(0);

    // Release batch enrichment -> batch submits FIRST, @-mention submits SECOND.
    releaseLookup('Alice');
    await h.session.lifecycle.drain();
    expect(h.submits).toHaveLength(2);
    expect(h.submits[0]!.sourceId).toBe('om_u1');
    expect(h.submits[0]!.text).toContain('unmentioned context line');
    expect(h.submits[1]!.sourceId).toBe('om_m1');
    expect(h.submits[1]!.text).toContain('please answer now');
    delete h.bot.resolveUserName;

    // 2. Re-check route & authorization AFTER learnTopicRoot (fillTopicRoot) on an unrooted exact topic:
    // while fillTopicRoot awaits a queued rebind from team-a to team-b, /dissolve must NOT dissolve team-b.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_root_race',
      thread_id: 'omt_root',
      team_name: 'team-a',
    });
    const origFill = h.session.routing.fillTopicRoot.bind(h.session.routing);
    let releaseRoot!: () => void;
    vi.spyOn(h.session.routing, 'fillTopicRoot').mockImplementationOnce(
      async (target, rootId) => {
        await new Promise<void>((resolve) => {
          releaseRoot = resolve;
        });
        await origFill(target, rootId);
      },
    );
    await h.bot.inject({
      messageId: 'om_root_dissolve',
      chatId: 'oc_root_race',
      chatType: 'group',
      threadId: 'omt_root',
      senderId: 'ou_operator',
      senderType: 'user',
      senderName: 'Op',
      messageType: 'text',
      rawContent: JSON.stringify({ text: '@_user_1 /dissolve' }),
      text: '@_user_1 /dissolve',
      resources: [],
      mentions: [h.botMention()],
      createTime: '3',
      raw: {},
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    // Rebind the topic from team-a to team-b before fillTopicRoot finishes.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_root_race',
      thread_id: 'omt_root',
      team_name: 'team-b',
    });
    releaseRoot();
    await h.session.lifecycle.drain();
    expect(h.dissolvedTeams).toEqual([]);

    // 3. E2E strict /bind flag rejection: /bind team-a --trust_group=false does NOT mutate or emit a bind card.
    const cardsBefore = h.bot.sentCards.length;
    await h.sendGroup({
      chatId: 'oc_inflight',
      senderId: 'ou_operator',
      text: '/bind team-a --trust_group=false',
      mentioned: true,
    });
    expect(h.bot.sentMessages.at(-1)?.text).toBe(
      'Unsupported options for /bind. Usage: /bind <team_name>',
    );
    expect(h.bot.sentCards).toHaveLength(cardsBefore);
    expect(h.session.routing.groupAccessForChat('oc_inflight')).toEqual({
      trustGroup: true,
      requireMention: false,
    });

    // 4. Route change occurring while batch is suspended on its FINAL authorization check:
    // the synchronous guard right after final decide aborts before deliver (nothing reaches team-b or Dispatcher).
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_final_decide',
      team_name: 'team-a',
      trust_group: true,
      require_mention: false,
    });
    await h.sendGroup({
      chatId: 'oc_final_decide',
      senderId: 'ou_stranger',
      messageId: 'om_fd_1',
      text: 'buffered before final decide race',
      mentioned: false,
    });
    const accessObj = (
      h.session as unknown as {
        access: {
          decide: (
            inbound: unknown,
            overrides?: unknown,
          ) => Promise<{ action: string }>;
        };
      }
    ).access;
    const origDecide = accessObj.decide.bind(accessObj);
    let decideCalls = 0;
    const secondDecideReached = deferred();
    let releaseFinalDecide!: () => void;
    const decideSpy = vi
      .spyOn(accessObj, 'decide')
      .mockImplementation(async (inbound, overrides) => {
        decideCalls += 1;
        const result = await origDecide(inbound, overrides);
        if (decideCalls === 2) {
          secondDecideReached.resolve();
          // Suspend right after the 2nd (final) decide inside deliverUnmentionedBatch.
          await new Promise<void>((resolve) => {
            releaseFinalDecide = resolve;
          });
        }
        return result;
      });
    const submitsBeforeRace = h.submits.length;
    vi.advanceTimersByTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    await secondDecideReached.promise;
    expect(decideCalls).toBe(2);
    // Rebind to team-b without options while batch is paused at final decide -> invalidates in-flight flush.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_final_decide',
      team_name: 'team-b',
    });
    releaseFinalDecide();
    await h.session.lifecycle.drain();
    decideSpy.mockRestore();
    expect(h.submits).toHaveLength(submitsBeforeRace);
    await h.closeSession();
  });

  it('enforces allowlisted public progress projection for /cot on even when global cotReasoning is enabled', async () => {
    const access: DispatcherAccessStateV3 = {
      ...defaultDispatcherAccessState(),
      dm_policy: 'allowlist',
      allow_users: ['ou_operator'],
      group: { policy: 'follow-user', allow_chats: [], require_mention: true },
    };
    // Explicitly enable global cotReasoning: true to prove /cot on NEVER exposes private reasoning or raw payloads.
    const h = await createHarness({ access, cotReasoning: true });
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_pub_cot',
      team_name: 'team-a',
      trust_group: true,
      require_mention: false,
    });
    await h.sendGroup({
      chatId: 'oc_pub_cot',
      senderId: 'ou_operator',
      text: '/cot on',
      mentioned: true,
    });
    await h.sendGroup({
      chatId: 'oc_pub_cot',
      senderId: 'ou_operator',
      messageId: 'om_pub_1',
      text: 'run diagnostic',
      mentioned: true,
    });

    const recipient = {
      teammateName: 'leader-a',
      role: 'team_leader' as const,
      teamName: 'team-a',
    };
    h.emitCore(
      input(
        recipient,
        'SYNTH_PRIVATE_INPUT_MARKER',
        'dispatcher',
        'src-private-input',
      ),
    );
    h.emitCore(
      input(recipient, 'SYNTH_CALLBACK_BODY_HIDDEN', 'teammate', 'src-cb', {
        kind: 'teammate_completion',
        producer: 'worker-1',
      }),
    );
    h.emitCore(
      activity(recipient, {
        kind: 'assistant.reasoning',
        id: 'reason-1',
        partIndex: 0,
        text: 'SYNTH_PRIVATE_REASONING_MARKER',
        status: 'completed',
        occurredAt: Date.now(),
      }),
    );
    h.emitCore(message(recipient, 'SYNTH_INTERNAL_ASSISTANT_MARKER'));
    h.emitCore(
      activity(recipient, {
        kind: 'tool.call',
        id: 'tool-1',
        toolName: 'Bash',
        action: 'run',
        status: 'started',
        summary: 'SYNTH_TOOL_SUMMARY_SECRET',
        invocation: 'SYNTH_TOOL_INVOCATION_SECRET',
        arguments: { token: 'SYNTH_SECRET_CRED_MARKER' },
        items: ['SYNTH_TOOL_ITEM_MARKER'],
        result: null,
        error: null,
        occurredAt: Date.now(),
      }),
    );
    h.emitCore(
      activity(recipient, {
        kind: 'tool.call',
        id: 'tool-1',
        toolName: 'Bash',
        action: 'run',
        status: 'completed',
        summary: 'SYNTH_TOOL_SUMMARY_SECRET',
        invocation: 'SYNTH_TOOL_INVOCATION_SECRET',
        arguments: { token: 'SYNTH_SECRET_CRED_MARKER' },
        items: ['SYNTH_TOOL_ITEM_MARKER'],
        result: 'SYNTH_TOOL_RESULT_MARKER',
        error: null,
        occurredAt: Date.now(),
      }),
    );
    h.emitCore(
      activity(recipient, {
        kind: 'token.usage',
        id: 'usage-1',
        inputTokens: 1200,
        outputTokens: 300,
        context: { usedTokens: 1500, windowTokens: 10000 },
        occurredAt: Date.now(),
      }),
    );
    h.emitCore(
      activity(recipient, {
        kind: 'turn.ended',
        status: 'failed',
        reason: 'SYNTH_RAW_END_REASON_MARKER',
        occurredAt: Date.now(),
      }),
    );
    await h.flushTime(1_000);

    const cards = h.cot.cards.filter((c) => c.chatId === 'oc_pub_cot');
    expect(cards).toHaveLength(1);
    const serialized = JSON.stringify(cards[0]!.events);
    // Positive allowlisted public progress assertions:
    expect(serialized).toContain('TEAMMATE CALLBACK · worker-1');
    expect(serialized).toContain('"toolCallName":"Bash"');
    expect(serialized).toContain('"text":"Completed"');
    expect(serialized).toContain('ctx 15% | total=1.5k in=1.2k out=300');
    expect(serialized).toContain('"eventType":"RUN_ERROR"');
    // Negative assertions — ZERO private/raw markers may leak:
    for (const marker of [
      'SYNTH_PRIVATE_INPUT_MARKER',
      'SYNTH_CALLBACK_BODY_HIDDEN',
      'SYNTH_PRIVATE_REASONING_MARKER',
      'SYNTH_INTERNAL_ASSISTANT_MARKER',
      'SYNTH_TOOL_SUMMARY_SECRET',
      'SYNTH_TOOL_INVOCATION_SECRET',
      'SYNTH_SECRET_CRED_MARKER',
      'SYNTH_TOOL_ITEM_MARKER',
      'SYNTH_TOOL_RESULT_MARKER',
      'SYNTH_RAW_END_REASON_MARKER',
    ]) {
      expect(serialized).not.toContain(marker);
    }

    // Final reply remains completely unaffected.
    const replyRes = await h.invokeMcp(LEADER_A, 'reply', {
      chat_id: 'oc_pub_cot',
      text: 'final public answer',
    });
    expect(replyRes.ok).toBe(true);
    await h.closeSession();
  });

  it('inherits parent group overrides for same-Team exact topics (messages + card clicks) while isolating cross-Team exact topics, and supports concurrent Space provisioning', async () => {
    const access: DispatcherAccessStateV3 = {
      ...defaultDispatcherAccessState(),
      dm_policy: 'allowlist',
      allow_users: ['ou_operator'],
      group: { policy: 'follow-user', allow_chats: [], require_mention: true },
    };
    const m1Submitted = deferred();
    const h = await createHarness({
      access,
      onTeamSubmit: async (_teamName, payload) => {
        if (payload['source_id'] === 'om_prov_m1') {
          m1Submitted.resolve();
        }
        return undefined;
      },
    });
    h.bot.setChatMode('oc_same_owner', 'topic');

    // 1. Same-Team parent + exact topic: parent trust_group=true + require_mention=false applies to exact topic too.
    expect(
      (
        await h.invokeMcp(DISPATCHER, 'bind_channel', {
          chat_id: 'oc_same_owner',
          team_name: 'team-a',
          trust_group: true,
          require_mention: false,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await h.invokeMcp(DISPATCHER, 'bind_channel', {
          chat_id: 'oc_same_owner',
          thread_id: 'omt_same',
          team_name: 'team-a',
        })
      ).ok,
    ).toBe(true);

    // Unmentioned stranger in same-Team exact topic batches and delivers to team-a.
    await h.sendGroup({
      chatId: 'oc_same_owner',
      threadId: 'omt_same',
      senderId: 'ou_stranger',
      messageId: 'om_same_u1',
      text: 'unmentioned in same-team exact topic',
      mentioned: false,
    });
    await h.flushTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(h.submits).toHaveLength(1);
    expect(h.submits[0]!.teamName).toBe('team-a');
    expect(h.submits[0]!.reminder).toBe(UNMENTIONED_GROUP_CHANNEL_REMINDER);

    // Mentioned stranger in same-Team exact topic also delivers to team-a.
    await h.sendGroup({
      chatId: 'oc_same_owner',
      threadId: 'omt_same',
      senderId: 'ou_stranger',
      messageId: 'om_same_m1',
      text: 'mentioned in same-team exact topic',
      mentioned: true,
    });
    expect(h.submits).toHaveLength(2);
    expect(h.submits[1]!.teamName).toBe('team-a');

    // Card click by stranger inside same-Team exact topic is ADMITTED.
    h.bot.readMessage = async ({ messageId }) => ({
      items: [
        {
          messageId,
          chatId: 'oc_same_owner',
          threadId: 'omt_same',
          senderId: 'ou_bot',
          senderType: 'app',
          messageType: 'interactive',
          content: '{}',
          deleted: false,
          malformed: false,
          mentions: [],
          createTime: '1',
          raw: {},
        },
      ],
    });
    const askRes = await h.invokeMcp(LEADER_A, 'ask_user_question', {
      chat_id: 'oc_same_owner',
      message_id: 'om_same_m1',
      questions: [
        {
          header: 'Pick',
          question: 'Proceed?',
          options: [
            { label: 'Yes', description: 'Yes' },
            { label: 'No', description: 'No' },
          ],
        },
      ],
    });
    expect(askRes.ok).toBe(true);
    const reqId =
      askRes.ok && typeof askRes.value === 'object' && askRes.value !== null
        ? String((askRes.value as Record<string, unknown>)['request_id'])
        : '';
    const clickAdmitted = await h.bot.injectCardAction({
      operatorOpenId: 'ou_stranger',
      openChatId: 'oc_same_owner',
      openMessageId: 'om_card_same_topic',
      actionValue: {
        dreamux_action: 'ask_user_pick',
        request_id: reqId,
        q_idx: '0',
        opt_idx: '0',
      },
      raw: {},
    });
    expect(JSON.stringify(clickAdmitted)).not.toContain(
      '你没有权限操作这张卡片',
    );

    // 2. Concurrent Collaboration Space provisioning: M1 and M2 arrive in one unbound topic;
    // M2 is held in resolveUserName until M1 commits provisioned-1 -> ONE Team created, BOTH submitted.
    h.bot.setChatMode('oc_space_conc', 'topic');
    await h.session.routing.bindSpace({
      spaceName: 'conc-space',
      containerChatId: 'oc_space_conc',
      display: 'Concurrent Space',
      leaderAgentRuntime: 'codex',
      identity: null,
      repo: null,
    });
    let releaseM2Lookup!: (name: string) => void;
    const m2PausedSignal = deferred();
    let m2Paused = false;
    h.bot.resolveUserName = async (openId) => {
      if (openId === 'ou_operator' && !m2Paused) {
        m2Paused = true;
        m2PausedSignal.resolve();
        return new Promise((resolve) => {
          releaseM2Lookup = resolve;
        });
      }
      return 'Operator';
    };
    const submitsBeforeProv = h.submits.length;
    // Inject M2 first (empty senderName -> pauses inside buildSubmission's resolveUserName after capturing provision plan).
    const m2Promise = h.bot.inject({
      messageId: 'om_prov_m2',
      chatId: 'oc_space_conc',
      chatType: 'group',
      threadId: 'omt_conc',
      senderId: 'ou_operator',
      senderType: 'user',
      senderName: '',
      messageType: 'text',
      rawContent: JSON.stringify({ text: '@_user_1 second message' }),
      text: '@_user_1 second message',
      resources: [],
      mentions: [h.botMention()],
      createTime: '2',
      raw: {},
    });
    await m2PausedSignal.promise;

    // M1 arrives with known senderName, runs team.create, commits topic route, and submits!
    await h.bot.inject({
      messageId: 'om_prov_m1',
      chatId: 'oc_space_conc',
      chatType: 'group',
      threadId: 'omt_conc',
      senderId: 'ou_operator',
      senderType: 'user',
      senderName: 'Op',
      messageType: 'text',
      rawContent: JSON.stringify({ text: '@_user_1 first message' }),
      text: '@_user_1 first message',
      resources: [],
      mentions: [h.botMention()],
      createTime: '1',
      raw: {},
    });
    // Wait deterministically for M1 to commit the topic binding and reach team.submit.
    await m1Submitted.promise;
    // Release M2 after M1 has already committed the new topic binding.
    releaseM2Lookup('Op');
    await m2Promise;
    await h.session.lifecycle.drain();
    delete h.bot.resolveUserName;

    expect(h.createdTeams).toEqual(['provisioned-1']);
    const provSubmits = h.submits.slice(submitsBeforeProv);
    expect(provSubmits).toHaveLength(2);
    expect(provSubmits.map((s) => s.teamName)).toEqual([
      'provisioned-1',
      'provisioned-1',
    ]);
    expect(provSubmits.map((s) => s.sourceId).sort()).toEqual([
      'om_prov_m1',
      'om_prov_m2',
    ]);
    await h.closeSession();
  });

  it('re-authorizes drained senders before delivery, restores still-eligible drained messages on mention failure, enforces pre-enqueue ordering, and blocks stale Dispatcher fallback on rejection', async () => {
    const access: DispatcherAccessStateV3 = {
      ...defaultDispatcherAccessState(),
      dm_policy: 'allowlist',
      allow_users: ['ou_operator'],
      group: { policy: 'follow-user', allow_chats: [], require_mention: true },
    };
    let rejectHook:
      ((teamName: string) => Promise<JsonValue | undefined>) | undefined;
    const h = await createHarness({
      access,
      unmentionedCooldownMs: 0,
      onTeamSubmit: async (teamName) =>
        rejectHook !== undefined ? rejectHook(teamName) : undefined,
    });

    // 1. Drained stranger revoked during mention formatting -> mention submits WITHOUT revoked stranger content.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_drain_reauth',
      team_name: 'team-a',
      trust_group: true,
      require_mention: false,
    });
    await h.sendGroup({
      chatId: 'oc_drain_reauth',
      senderId: 'ou_stranger',
      messageId: 'om_revoked_u',
      text: 'SYNTH_REVOKED_STRANGER_CONTENT',
      mentioned: false,
    });
    let releaseFormat!: (name: string) => void;
    const formatPausedSignal = deferred();
    let formatPaused = false;
    h.bot.resolveUserName = () => {
      if (!formatPaused) {
        formatPaused = true;
        formatPausedSignal.resolve();
        return new Promise((resolve) => {
          releaseFormat = resolve;
        });
      }
      return Promise.resolve('Op');
    };
    const mentionInject = h.bot.inject({
      messageId: 'om_op_m',
      chatId: 'oc_drain_reauth',
      chatType: 'group',
      senderId: 'ou_operator',
      senderType: 'user',
      senderName: '',
      messageType: 'text',
      rawContent: JSON.stringify({ text: '@_user_1 operator question' }),
      text: '@_user_1 operator question',
      resources: [],
      mentions: [h.botMention()],
      createTime: '2',
      raw: {},
    });
    await formatPausedSignal.promise;
    // Revoke trust_group on the SAME Team while formatting is in flight.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_drain_reauth',
      team_name: 'team-a',
      trust_group: false,
    });
    releaseFormat('Op');
    await mentionInject;
    await h.session.lifecycle.drain();
    delete h.bot.resolveUserName;

    expect(h.submits).toHaveLength(1);
    expect(h.submits[0]!.sourceId).toBe('om_op_m');
    expect(h.submits[0]!.text).toContain('operator question');
    expect(h.submits[0]!.text).not.toContain('SYNTH_REVOKED_STRANGER_CONTENT');

    // 1b. Final isGroupStillValid TOCTOU: pause the final mention decide AFTER buildVerifiedMentionSubmission,
    // revoke trust_group on the same Team -> synchronous routeEpoch check strips stale drained prefix before deliver!
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_final_epoch',
      team_name: 'team-a',
      trust_group: true,
      require_mention: false,
    });
    await h.sendGroup({
      chatId: 'oc_final_epoch',
      senderId: 'ou_stranger',
      messageId: 'om_epoch_u',
      text: 'SYNTH_EPOCH_REVOKED_STRANGER',
      mentioned: false,
    });
    const accessForEpoch = (
      h.session as unknown as {
        access: {
          decide: (
            inbound: Record<string, unknown>,
            overrides?: unknown,
          ) => Promise<{ action: string }>;
        };
      }
    ).access;
    const origEpochDecide = accessForEpoch.decide.bind(accessForEpoch);
    let operatorDecideCount = 0;
    const finalOpDecideReached = deferred();
    let releaseFinalOpDecide!: () => void;
    const epochDecideSpy = vi
      .spyOn(accessForEpoch, 'decide')
      .mockImplementation(async (inb, overrides) => {
        const res = await origEpochDecide(inb, overrides);
        if (
          inb['chat_id'] === 'oc_final_epoch' &&
          inb['sender_id'] === 'ou_operator' &&
          inb['bot_mentioned'] === true
        ) {
          operatorDecideCount += 1;
          // 1: pre-learnTopicRoot, 2: post-learnTopicRoot, 3: post-waitForInFlight, 4: final isGroupStillValid!
          if (operatorDecideCount === 4) {
            finalOpDecideReached.resolve();
            await new Promise<void>((resolve) => {
              releaseFinalOpDecide = resolve;
            });
          }
        }
        return res;
      });
    const epochMention = h.bot.inject({
      messageId: 'om_epoch_m',
      chatId: 'oc_final_epoch',
      chatType: 'group',
      senderId: 'ou_operator',
      senderType: 'user',
      senderName: 'Op',
      messageType: 'text',
      rawContent: JSON.stringify({ text: '@_user_1 epoch mention' }),
      text: '@_user_1 epoch mention',
      resources: [],
      mentions: [h.botMention()],
      createTime: '2',
      raw: {},
    });
    await finalOpDecideReached.promise;
    // Revoke trust_group on the SAME Team while final isGroupStillValid is paused!
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_final_epoch',
      team_name: 'team-a',
      trust_group: false,
    });
    releaseFinalOpDecide();
    await epochMention;
    await h.session.lifecycle.drain();
    epochDecideSpy.mockRestore();

    expect(h.submits.at(-1)?.sourceId).toBe('om_epoch_m');
    expect(h.submits.at(-1)?.text).toContain('epoch mention');
    expect(h.submits.at(-1)?.text).not.toContain(
      'SYNTH_EPOCH_REVOKED_STRANGER',
    );

    // 2. Drained operator message restored when carrying stranger mention fails (trust revoked mid-mention).
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_restore',
      team_name: 'team-a',
      trust_group: true,
      require_mention: false,
    });
    await h.sendGroup({
      chatId: 'oc_restore',
      senderId: 'ou_operator',
      messageId: 'om_op_u_keep',
      text: 'operator unmentioned note to preserve',
      mentioned: false,
    });
    let releaseStrangerLookup!: (name: string) => void;
    const strangerPausedSignal = deferred();
    let strangerPaused = false;
    h.bot.resolveUserName = () => {
      if (!strangerPaused) {
        strangerPaused = true;
        strangerPausedSignal.resolve();
        return new Promise((resolve) => {
          releaseStrangerLookup = resolve;
        });
      }
      return Promise.resolve('User');
    };
    const failingMention = h.bot.inject({
      messageId: 'om_stranger_m_fail',
      chatId: 'oc_restore',
      chatType: 'group',
      senderId: 'ou_stranger',
      senderType: 'user',
      senderName: '',
      messageType: 'text',
      rawContent: JSON.stringify({ text: '@_user_1 stranger mention' }),
      text: '@_user_1 stranger mention',
      resources: [],
      mentions: [h.botMention()],
      createTime: '3',
      raw: {},
    });
    await strangerPausedSignal.promise;
    // Revoke trust_group while keeping require_mention=false on team-a -> stranger mention fails, operator U stays eligible!
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_restore',
      team_name: 'team-a',
      trust_group: false,
      require_mention: false,
    });
    releaseStrangerLookup('Stranger');
    await failingMention;
    await h.session.lifecycle.drain();
    delete h.bot.resolveUserName;

    // Mention dropped; restored operator unmentioned message flushes on debounce!
    const submitsBeforeRestoreFlush = h.submits.length;
    await h.flushTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(h.submits).toHaveLength(submitsBeforeRestoreFlush + 1);
    expect(h.submits.at(-1)?.sourceId).toBe('om_op_u_keep');
    expect(h.submits.at(-1)?.text).toContain(
      'operator unmentioned note to preserve',
    );

    // 3. Pre-enqueue ordering: earlier U held in getChatMode cannot overtake later M.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_order',
      team_name: 'team-a',
      trust_group: true,
      require_mention: false,
    });
    let releaseUChatMode!: (mode: 'topic' | 'group' | undefined) => void;
    const uModeBlockedSignal = deferred();
    let uModeBlocked = false;
    h.bot.getChatMode = () => {
      if (!uModeBlocked) {
        uModeBlocked = true;
        uModeBlockedSignal.resolve();
        return new Promise((resolve) => {
          releaseUChatMode = resolve;
        });
      }
      return Promise.resolve('topic');
    };
    const uBeforeM = h.bot.inject({
      messageId: 'om_u_early',
      chatId: 'oc_order',
      chatType: 'group',
      threadId: 'omt_ord',
      senderId: 'ou_operator',
      senderType: 'user',
      senderName: 'Op',
      messageType: 'text',
      rawContent: JSON.stringify({ text: 'earlier unmentioned' }),
      text: 'earlier unmentioned',
      resources: [],
      mentions: [],
      createTime: '1',
      raw: {},
    });
    await uModeBlockedSignal.promise;
    const submitsBeforeOrder = h.submits.length;
    const mAfterU = h.bot.inject({
      messageId: 'om_m_later',
      chatId: 'oc_order',
      chatType: 'group',
      threadId: 'omt_ord',
      senderId: 'ou_operator',
      senderType: 'user',
      senderName: 'Op',
      messageType: 'text',
      rawContent: JSON.stringify({ text: '@_user_1 later mention' }),
      text: '@_user_1 later mention',
      resources: [],
      mentions: [h.botMention()],
      createTime: '2',
      raw: {},
    });
    await Promise.resolve();
    await Promise.resolve();
    // M waits for earlier U before submitting.
    expect(h.submits).toHaveLength(submitsBeforeOrder);
    releaseUChatMode('topic');
    await Promise.all([uBeforeM, mAfterU]);
    await h.session.lifecycle.drain();
    h.bot.getChatMode = async () => 'group';
    expect(h.submits).toHaveLength(submitsBeforeOrder + 1);
    expect(h.submits.at(-1)?.sourceId).toBe('om_m_later');
    expect(h.submits.at(-1)?.text).toContain('earlier unmentioned');
    expect(h.submits.at(-1)?.text).toContain('later mention');

    // 4. Rejected Team submit must NOT fall back to Dispatcher when route rebound to team-b
    // OR when sender was authorized solely by the removed binding's trust_group.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_reject_rebind',
      team_name: 'team-a',
    });
    let releaseReject!: () => void;
    const rejectEnteredSignal = deferred();
    rejectHook = async (teamName) => {
      if (teamName === 'team-a') {
        rejectEnteredSignal.resolve();
        await new Promise<void>((resolve) => {
          releaseReject = resolve;
        });
        throw Object.assign(new Error('Team closed'), { code: 'TEAM_CLOSED' });
      }
      return undefined;
    };
    const submitsBeforeRej = h.submits.length;
    const rejPromise = h.bot.inject({
      messageId: 'om_rej_1',
      chatId: 'oc_reject_rebind',
      chatType: 'group',
      senderId: 'ou_operator',
      senderType: 'user',
      senderName: 'Op',
      messageType: 'text',
      rawContent: JSON.stringify({ text: '@_user_1 trigger reject' }),
      text: '@_user_1 trigger reject',
      resources: [],
      mentions: [h.botMention()],
      createTime: '4',
      raw: {},
    });
    await rejectEnteredSignal.promise;
    // Rebind oc_reject_rebind to team-b while team-a submit is pending!
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_reject_rebind',
      team_name: 'team-b',
    });
    releaseReject();
    await rejPromise;
    await h.session.lifecycle.drain();
    // Must NOT fall back to Dispatcher!
    expect(h.submits).toHaveLength(submitsBeforeRej);

    // 5. Binding-level trust_group stranger rejected with TEAM_CLOSED -> row removed -> NO Dispatcher fallback.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_reject_trust',
      team_name: 'team-c',
      trust_group: true,
    });
    rejectHook = async (teamName) => {
      if (teamName === 'team-c') {
        throw Object.assign(new Error('Team closed'), { code: 'TEAM_CLOSED' });
      }
      return undefined;
    };
    const submitsBeforeTrustRej = h.submits.length;
    await h.sendGroup({
      chatId: 'oc_reject_trust',
      senderId: 'ou_stranger',
      messageId: 'om_rej_trust',
      text: 'stranger via trust_group only',
      mentioned: true,
    });
    expect(h.submits).toHaveLength(submitsBeforeTrustRej);
    rejectHook = undefined;
    await h.closeSession();
  });

  it('quarantines queued COT outbox events on /cot on, /cot off, mid-turn trust_group default-off, mid-turn /cot verbose upgrade, and A->B handover', async () => {
    const access: DispatcherAccessStateV3 = {
      ...defaultDispatcherAccessState(),
      dm_policy: 'allowlist',
      allow_users: ['ou_operator'],
      group: { policy: 'follow-user', allow_chats: [], require_mention: true },
    };
    const h = await createHarness({ access, cotReasoning: true });

    // Block `createCot` on the FakeCotClient, start a verbose card, queue raw
    // verbose markers into its outbox while create is stalled, then toggle
    // /cot on BEFORE releasing createCot -> ZERO queued raw markers may be sent!
    const origCreate = h.cot.createCot.bind(h.cot);
    let releaseCreate!: () => void;
    const createPausedSignal = deferred();
    let createPaused = false;
    const createSpy = vi
      .spyOn(h.cot, 'createCot')
      .mockImplementation(async (req) => {
        if (!createPaused) {
          createPaused = true;
          createPausedSignal.resolve();
          await new Promise<void>((resolve) => {
            releaseCreate = resolve;
          });
        }
        return origCreate(req);
      });

    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_quarantine',
      team_name: 'team-a',
    });
    await h.sendGroup({
      chatId: 'oc_quarantine',
      senderId: 'ou_operator',
      messageId: 'om_q_1',
      text: 'start work',
      mentioned: true,
    });
    await createPausedSignal.promise;

    const teamARecipient = {
      teammateName: 'leader-a',
      role: 'team_leader' as const,
      teamName: 'team-a',
    };
    h.emitCore(
      activity(teamARecipient, {
        kind: 'assistant.reasoning',
        id: 'rq-1',
        partIndex: 0,
        text: 'SYNTH_QUEUED_REASONING_MARKER',
        status: 'completed',
        occurredAt: Date.now(),
      }),
    );
    h.emitCore(message(teamARecipient, 'SYNTH_QUEUED_ASSISTANT_MARKER'));
    h.emitCore(
      activity(teamARecipient, {
        kind: 'tool.call',
        id: 'tq-1',
        toolName: 'Bash',
        action: 'run',
        status: 'started',
        summary: 'SYNTH_QUEUED_TOOL_SUMMARY',
        invocation: 'SYNTH_QUEUED_TOOL_CMD',
        arguments: null,
        items: [],
        result: null,
        error: null,
        occurredAt: Date.now(),
      }),
    );

    // Toggle /cot on while createCot is stalled and raw markers are queued!
    await h.sendGroup({
      chatId: 'oc_quarantine',
      senderId: 'ou_operator',
      text: '/cot on',
      mentioned: true,
    });
    expect(h.bot.sentMessages.at(-1)?.text).toBe(
      'COT mode for Team "team-a" is now on.',
    );
    createSpy.mockRestore();
    releaseCreate();
    await h.flushTime(1_000);

    // Card 0 closed cleanly with ZERO queued raw markers appended after /cot on!
    const card0Serialized = JSON.stringify(h.cot.cards[0]!.events);
    expect(card0Serialized).not.toContain('SYNTH_QUEUED_REASONING_MARKER');
    expect(card0Serialized).not.toContain('SYNTH_QUEUED_ASSISTANT_MARKER');
    expect(card0Serialized).not.toContain('SYNTH_QUEUED_TOOL_SUMMARY');
    expect(card0Serialized).not.toContain('SYNTH_QUEUED_TOOL_CMD');
    expect(cotTerminal(h.cot.cards[0]!)).toBe('done');

    // Subsequent activity opens a FRESH brief (`on`) card (never reusing card 0).
    h.emitCore(
      activity(teamARecipient, {
        kind: 'assistant.reasoning',
        id: 'rq-2',
        partIndex: 0,
        text: 'SYNTH_AFTER_COT_ON_REASONING',
        status: 'completed',
        occurredAt: Date.now(),
      }),
    );
    h.emitCore(
      activity(teamARecipient, {
        kind: 'tool.call',
        id: 'tq-2',
        toolName: 'Read',
        action: 'read',
        status: 'started',
        summary: 'SYNTH_AFTER_COT_ON_PATH',
        invocation: null,
        arguments: null,
        items: [],
        result: null,
        error: null,
        occurredAt: Date.now(),
      }),
    );
    await h.flushTime(1_000);
    const qCards = h.cot.cards.filter((c) => c.chatId === 'oc_quarantine');
    expect(qCards).toHaveLength(2);
    const card1Serialized = JSON.stringify(qCards[1]!.events);
    expect(card1Serialized).toContain('"toolCallName":"Read"');
    expect(card1Serialized).not.toContain('SYNTH_AFTER_COT_ON_REASONING');
    expect(card1Serialized).not.toContain('SYNTH_AFTER_COT_ON_PATH');

    // Stall the next appendCot while Search is queued in outbox, then run /cot off -> Search is discarded before flush!
    const origAppend = h.cot.appendCot.bind(h.cot);
    let releaseAppend!: () => void;
    const appendPausedSignal = deferred();
    let appendPaused = false;
    const appendSpy = vi
      .spyOn(h.cot, 'appendCot')
      .mockImplementation(async (req) => {
        if (!appendPaused) {
          appendPaused = true;
          appendPausedSignal.resolve();
          await new Promise<void>((resolve) => {
            releaseAppend = resolve;
          });
        }
        return origAppend(req);
      });
    // Emit a benign activity that enters appendCot and pauses it; while paused, queue Search.
    h.emitCore(
      activity(teamARecipient, {
        kind: 'context.compacted',
        id: 'cmp-stall',
        occurredAt: Date.now(),
      }),
    );
    await appendPausedSignal.promise;
    h.emitCore(
      activity(teamARecipient, {
        kind: 'tool.call',
        id: 'tq-3',
        toolName: 'Search',
        action: 'search',
        status: 'started',
        summary: null,
        invocation: null,
        arguments: null,
        items: [],
        result: null,
        error: null,
        occurredAt: Date.now(),
      }),
    );
    await h.sendGroup({
      chatId: 'oc_quarantine',
      senderId: 'ou_operator',
      text: '/cot off',
      mentioned: true,
    });
    appendSpy.mockRestore();
    releaseAppend();
    await h.flushTime(1_000);
    expect(JSON.stringify(qCards[1]!.events)).not.toContain(
      '"toolCallName":"Search"',
    );
    expect(cotTerminal(qCards[1]!)).toBe('done');

    // 2. Enabling trust_group: true mid-turn transitions an ordinary Team from default verbose -> default off
    //    (closes card & retires anchor so subsequent raw events emit nothing); disabling trust_group returns
    //    the Team to default verbose on the next turn.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_trust_drop',
      team_name: 'team-b',
    });
    await h.sendGroup({
      chatId: 'oc_trust_drop',
      senderId: 'ou_operator',
      messageId: 'om_td_1',
      text: 'start ordinary turn',
      mentioned: true,
    });
    await h.flushTime(1_000);
    expect(
      h.cot.cards.filter((c) => c.chatId === 'oc_trust_drop'),
    ).toHaveLength(1);

    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_trust_drop',
      team_name: 'team-b',
      trust_group: true,
    });
    const teamBRecipient = {
      teammateName: 'leader-b',
      role: 'team_leader' as const,
      teamName: 'team-b',
    };
    h.emitCore(
      activity(teamBRecipient, {
        kind: 'assistant.reasoning',
        id: 'td-r1',
        partIndex: 0,
        text: 'SYNTH_POST_TRUST_ENABLE_REASONING',
        status: 'completed',
        occurredAt: Date.now(),
      }),
    );
    h.emitCore(message(teamBRecipient, 'SYNTH_POST_TRUST_ENABLE_ASSISTANT'));
    await h.flushTime(1_000);
    const bCardsAfter = h.cot.cards.filter((c) => c.chatId === 'oc_trust_drop');
    expect(bCardsAfter).toHaveLength(1);
    expect(cotTerminal(bCardsAfter[0]!)).toBe('done');
    expect(JSON.stringify(bCardsAfter[0]!.events)).not.toContain(
      'SYNTH_POST_TRUST_ENABLE_REASONING',
    );
    expect(JSON.stringify(bCardsAfter[0]!.events)).not.toContain(
      'SYNTH_POST_TRUST_ENABLE_ASSISTANT',
    );

    // Next @-mention under trust_group: true gets reaction receipt and zero new COT cards.
    await h.sendGroup({
      chatId: 'oc_trust_drop',
      senderId: 'ou_operator',
      messageId: 'om_td_2',
      text: 'trusted turn defaults off',
      mentioned: true,
    });
    await h.flushTime(100);
    expect(
      h.cot.cards.filter((c) => c.chatId === 'oc_trust_drop'),
    ).toHaveLength(1);
    expect(
      h.bot.reactions
        .filter((r) => r.messageId === 'om_td_2')
        .map((r) => r.emoji),
    ).toEqual([IN_PROGRESS_REACTION_EMOJI]);

    // Turning trust_group back off returns Team B (which has no explicit /cot override) to default verbose.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_trust_drop',
      team_name: 'team-b',
      trust_group: false,
    });
    await h.sendGroup({
      chatId: 'oc_trust_drop',
      senderId: 'ou_operator',
      messageId: 'om_td_3',
      text: 'back to verbose default',
      mentioned: true,
    });
    h.emitCore(message(teamBRecipient, 'SYNTH_RESTORED_VERBOSE_MSG'));
    await h.flushTime(1_000);
    const bCardsRestored = h.cot.cards.filter(
      (c) => c.chatId === 'oc_trust_drop',
    );
    expect(bCardsRestored).toHaveLength(2);
    expect(JSON.stringify(bCardsRestored[1]!.events)).toContain(
      'SYNTH_RESTORED_VERBOSE_MSG',
    );

    // 3. A -> B handover in the same chat: A's queued outbox is quarantined/interrupted; B gets its own fresh card.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_handover_cot',
      team_name: 'team-b',
    });
    await h.sendGroup({
      chatId: 'oc_handover_cot',
      senderId: 'ou_operator',
      messageId: 'om_hc_1',
      text: 'start b',
      mentioned: true,
    });
    // Advance only 100ms (inside the 500ms append pacing window) after card creation so next event sits queued in outbox.
    await h.flushTime(100);
    h.emitCore(
      activity(teamBRecipient, {
        kind: 'tool.call',
        id: 'hc-t1',
        toolName: 'Bash',
        action: 'run',
        status: 'started',
        summary: null,
        invocation: null,
        arguments: null,
        items: [],
        result: null,
        error: null,
        occurredAt: Date.now(),
      }),
    );
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_handover_cot',
      team_name: 'team-c',
    });
    await h.sendGroup({
      chatId: 'oc_handover_cot',
      senderId: 'ou_operator',
      messageId: 'om_hc_2',
      text: 'start c',
      mentioned: true,
    });
    await h.flushTime(1_000);
    const hcCards = h.cot.cards.filter((c) => c.chatId === 'oc_handover_cot');
    expect(hcCards).toHaveLength(2);
    expect(cotTerminal(hcCards[0]!)).toBe('interrupted');
    expect(JSON.stringify(hcCards[0]!.events)).not.toContain(
      '"toolCallName":"Bash"',
    );
    expect(hcCards[1]!.originMessageId).toBe('om_hc_2');
    await h.closeSession();
  });

  it('supports /cot [off|on|verbose] for Dispatcher in DM and unbound groups, persists across restart, stays isolated from Teams, and refuses provision topics', async () => {
    const access: DispatcherAccessStateV3 = {
      ...defaultDispatcherAccessState(),
      dm_policy: 'allowlist',
      allow_users: ['ou_operator'],
      group: { policy: 'follow-user', allow_chats: [], require_mention: true },
    };
    const h = await createHarness({ access, cotReasoning: true });
    const dispatcherRecipient = {
      teammateName: 'dispatcher',
      role: 'dispatcher' as const,
      teamName: null,
    };
    const teamARecipient = {
      teammateName: 'leader-a',
      role: 'team_leader' as const,
      teamName: 'team-a',
    };

    // Bind team-a (ordinary group -> default verbose) and a Collaboration Space.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_team_a',
      team_name: 'team-a',
    });
    await h.session.routing.bindSpace({
      spaceName: 'space-cot',
      containerChatId: 'oc_space_cot',
      display: null,
      leaderAgentRuntime: 'codex',
      identity: null,
      repo: null,
    });
    h.bot.setChatMode('oc_space_cot', 'topic');

    // 1. Default status in DM is verbose.
    await h.sendDm({ chatId: 'oc_dm', text: '/cot' });
    expect(h.bot.sentMessages.at(-1)?.text).toBe(
      'COT mode for Dispatcher is currently verbose (default).',
    );

    // 2. Unprovisioned Collaboration Space topic refuses /cot without mutating Dispatcher mode.
    await h.sendGroup({
      chatId: 'oc_space_cot',
      threadId: 'omt_unprov',
      senderId: 'ou_operator',
      text: '/cot off',
      mentioned: true,
    });
    expect(h.bot.sentMessages.at(-1)?.text).toBe(
      'This conversation has no bound Team.',
    );
    expect(h.session.routing.cotPreference(null)).toBeUndefined();

    // 3. Switch Dispatcher to `on` (brief mode) from DM -> omits reasoning & raw payloads while Team A stays verbose.
    await h.sendDm({ chatId: 'oc_dm', text: '/cot on' });
    expect(h.bot.sentMessages.at(-1)?.text).toBe(
      'COT mode for Dispatcher is now on.',
    );
    await h.sendDm({
      chatId: 'oc_dm',
      messageId: 'om_dm_on',
      text: 'check status',
    });
    h.emitCore(
      activity(dispatcherRecipient, {
        kind: 'assistant.reasoning',
        id: 'dr-1',
        partIndex: 0,
        text: 'SYNTH_DISP_ON_REASONING_HIDDEN',
        status: 'completed',
        occurredAt: Date.now(),
      }),
    );
    h.emitCore(message(dispatcherRecipient, 'SYNTH_DISP_ON_ASSISTANT_HIDDEN'));
    h.emitCore(
      activity(dispatcherRecipient, {
        kind: 'tool.call',
        id: 'dt-1',
        toolName: 'Read',
        action: 'read',
        status: 'started',
        summary: 'SYNTH_DISP_ON_PATH_HIDDEN',
        invocation: null,
        arguments: null,
        items: [],
        result: null,
        error: null,
        occurredAt: Date.now(),
      }),
    );
    await h.sendGroup({
      chatId: 'oc_team_a',
      senderId: 'ou_operator',
      messageId: 'om_ta_v1',
      text: 'team a still verbose',
      mentioned: true,
    });
    h.emitCore(message(teamARecipient, 'SYNTH_TEAM_A_VERBOSE_STILL_VISIBLE'));
    await h.flushTime(1_000);

    const dmOnCards = h.cot.cards.filter((c) => c.chatId === 'oc_dm');
    expect(dmOnCards).toHaveLength(1);
    const dmOnSerialized = JSON.stringify(dmOnCards[0]!.events);
    expect(dmOnSerialized).toContain('"toolCallName":"Read"');
    expect(dmOnSerialized).not.toContain('SYNTH_DISP_ON_REASONING_HIDDEN');
    expect(dmOnSerialized).not.toContain('SYNTH_DISP_ON_ASSISTANT_HIDDEN');
    expect(dmOnSerialized).not.toContain('SYNTH_DISP_ON_PATH_HIDDEN');
    const taCards = h.cot.cards.filter((c) => c.chatId === 'oc_team_a');
    expect(taCards).toHaveLength(1);
    expect(JSON.stringify(taCards[0]!.events)).toContain(
      'SYNTH_TEAM_A_VERBOSE_STILL_VISIBLE',
    );

    // 4. Switch Dispatcher to `off` -> closes open card, suppresses new cards, and shows Get -> OnIt in DM.
    await h.sendDm({ chatId: 'oc_dm', text: '/cot off' });
    await h.flushTime(500);
    expect(h.bot.sentMessages.at(-1)?.text).toBe(
      'COT mode for Dispatcher is now off.',
    );
    expect(cotTerminal(dmOnCards[0]!)).toBe('done');

    await h.sendDm({
      chatId: 'oc_dm',
      messageId: 'om_dm_off',
      text: 'work silently',
    });
    await h.flushTime(50);
    expect(h.cot.cards.filter((c) => c.chatId === 'oc_dm')).toHaveLength(1);
    expect(
      h.bot.reactions
        .filter((r) => r.messageId === 'om_dm_off')
        .map((r) => r.emoji),
    ).toEqual([IN_PROGRESS_REACTION_EMOJI]);

    // Dispatcher reply without message_id clears the DM reaction!
    await h.invokeMcp(DISPATCHER, 'reply', {
      chat_id: 'oc_dm',
      text: 'done in DM',
    });
    await h.flushTime(50);
    expect(
      h.bot.reactions.filter((r) => r.messageId === 'om_dm_off'),
    ).toHaveLength(0);

    // 5. Switch Dispatcher to `verbose` from an unbound group -> full COT details + reasoning render again.
    await h.sendGroup({
      chatId: 'oc_unbound_disp',
      senderId: 'ou_operator',
      text: '/cot verbose',
      mentioned: true,
    });
    expect(h.bot.sentMessages.at(-1)?.text).toBe(
      'COT mode for Dispatcher is now verbose.',
    );
    await h.sendGroup({
      chatId: 'oc_unbound_disp',
      senderId: 'ou_operator',
      messageId: 'om_disp_v',
      text: 'verbose dispatcher turn',
      mentioned: true,
    });
    h.emitCore(
      activity(dispatcherRecipient, {
        kind: 'assistant.reasoning',
        id: 'dr-2',
        partIndex: 0,
        text: 'SYNTH_DISP_VERBOSE_REASONING_VISIBLE',
        status: 'completed',
        occurredAt: Date.now(),
      }),
    );
    h.emitCore(message(dispatcherRecipient, 'SYNTH_DISP_VERBOSE_MSG_VISIBLE'));
    await h.flushTime(1_000);
    const dispVerboseCards = h.cot.cards.filter(
      (c) => c.chatId === 'oc_unbound_disp',
    );
    expect(dispVerboseCards).toHaveLength(1);
    const dispVerboseSerialized = JSON.stringify(dispVerboseCards[0]!.events);
    expect(dispVerboseSerialized).toContain(
      'SYNTH_DISP_VERBOSE_REASONING_VISIBLE',
    );
    expect(dispVerboseSerialized).toContain('SYNTH_DISP_VERBOSE_MSG_VISIBLE');

    // 6. Persists across restart and survives Team dissolution.
    await h.sendDm({ chatId: 'oc_dm', text: '/cot on' });
    const savedStateDir = h.stateDir;
    const savedCacheDir = h.attachmentCacheDir;
    h.emitCore(teamState('team-a', 'leader-a', 'closed'));
    await h.session.routing.close();
    await h.closeSession();

    const h2 = await createHarness({
      stateDir: savedStateDir,
      attachmentCacheDir: savedCacheDir,
      access,
    });
    expect(h2.session.routing.cotPreference(null)).toBe('on');
    await h2.sendDm({ chatId: 'oc_dm', text: '/cot' });
    expect(h2.bot.sentMessages.at(-1)?.text).toBe(
      'COT mode for Dispatcher is currently on.',
    );
    await h2.closeSession();
  });

  it('warms access.json on cold group and exact-topic bind_channel and reconciles live COT when a topic inherits global require_mention: false', async () => {
    const access: DispatcherAccessStateV3 = {
      ...defaultDispatcherAccessState(),
      dm_policy: 'allowlist',
      allow_users: ['ou_operator'],
      group: { policy: 'follow-user', allow_chats: [], require_mention: false },
    };
    const h = await createHarness({ access });
    // 1. Cold session: no inbound message has loaded access.json yet. Plain whole-group bind_channel.
    const res = await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_cold_global_nomention',
      team_name: 'team-a',
    });
    expect(res.ok).toBe(true);
    await h.flushTime(100);
    const teamARecipient = {
      teammateName: 'leader-a',
      role: 'team_leader' as const,
      teamName: 'team-a',
    };
    h.emitCore(message(teamARecipient, 'SYNTH_COLD_BIND_LEAK'));
    await h.flushTime(1_000);
    expect(
      h.cot.cards.filter((c) => c.chatId === 'oc_cold_global_nomention'),
    ).toHaveLength(0);

    // 2. Cold session exact-topic rebind with an existing root under global require_mention: false.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_cold_topic_chat',
      thread_id: 'omt_cold_1',
      team_name: 'team-b',
    });
    await h.session.routing.fillTopicRoot(
      { kind: 'topic', chatId: 'oc_cold_topic_chat', threadId: 'omt_cold_1' },
      'om_cold_topic_root',
    );
    const savedStateDir = h.stateDir;
    const savedCacheDir = h.attachmentCacheDir;
    await h.closeSession();

    const hColdTopic = await createHarness({
      stateDir: savedStateDir,
      attachmentCacheDir: savedCacheDir,
      access,
    });
    const topicRebind = await hColdTopic.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_cold_topic_chat',
      thread_id: 'omt_cold_1',
      team_name: 'team-b',
    });
    expect(topicRebind.ok).toBe(true);
    await hColdTopic.flushTime(100);
    const teamBRecipient = {
      teammateName: 'leader-b',
      role: 'team_leader' as const,
      teamName: 'team-b',
    };
    hColdTopic.emitCore(message(teamBRecipient, 'SYNTH_COLD_TOPIC_BIND_LEAK'));
    await hColdTopic.flushTime(1_000);
    expect(
      hColdTopic.cot.cards.filter((c) => c.chatId === 'oc_cold_topic_chat'),
    ).toHaveLength(0);

    // 3. Warm exact-topic bind inheriting global require_mention: false reconciles a Team's active
    //    verbose card in another require_mention: true group immediately (even if quickly unbound).
    await hColdTopic.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_warm_mention_true',
      team_name: 'team-c',
      require_mention: true,
    });
    await hColdTopic.sendGroup({
      chatId: 'oc_warm_mention_true',
      senderId: 'ou_operator',
      messageId: 'om_warm_c1',
      text: 'start verbose in mention-true group',
      mentioned: true,
    });
    await hColdTopic.flushTime(100);
    const teamCRecipient = {
      teammateName: 'leader-c',
      role: 'team_leader' as const,
      teamName: 'team-c',
    };
    hColdTopic.emitCore(message(teamCRecipient, 'SYNTH_PRE_TOPIC_OFF_QUEUED'));
    // Bind an exact topic inheriting global require_mention: false -> flips team-c default to off!
    await hColdTopic.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_warm_topic_inherit',
      thread_id: 'omt_inherit_1',
      team_name: 'team-c',
    });
    // Quickly unbind the topic within the 500ms append cadence -> queued text must stay quarantined!
    await hColdTopic.invokeMcp(DISPATCHER, 'unbind_channel', {
      chat_id: 'oc_warm_topic_inherit',
      thread_id: 'omt_inherit_1',
    });
    await hColdTopic.flushTime(1_000);
    const warmCards = hColdTopic.cot.cards.filter(
      (c) => c.chatId === 'oc_warm_mention_true',
    );
    expect(warmCards).toHaveLength(1);
    expect(cotTerminal(warmCards[0]!)).toBe('done');
    expect(JSON.stringify(warmCards[0]!.events)).not.toContain(
      'SYNTH_PRE_TOPIC_OFF_QUEUED',
    );
    await hColdTopic.closeSession();
  });

  it('overrides per-group unmentioned_cooldown_ms on bind_channel (preserve/null/cross-Team reset/topic inheritance/persistence/corrupt fail-loud)', async () => {
    const access: DispatcherAccessStateV3 = {
      ...defaultDispatcherAccessState(),
      dm_policy: 'allowlist',
      allow_users: ['ou_operator'],
      group: { policy: 'follow-user', allow_chats: [], require_mention: true },
    };
    const stateDir = mkdtempSync(join(tmpdir(), 'dreamux-feishu-cd-'));
    tempDirs.push(stateDir);
    const h = await createHarness({
      stateDir,
      access,
      unmentionedCooldownMs: 60_000,
    });

    // Team A binds group 1 with a 10s cooldown override (TeamLeader self-service),
    // Team B binds group 2 with default inherited 60s cooldown.
    const bindA = await h.invokeMcp(LEADER_A, 'bind_channel', {
      chat_id: 'oc_fast_cd',
      require_mention: false,
      unmentioned_cooldown_ms: 10_000,
    });
    expect(bindA).toMatchObject({
      ok: true,
      value: {
        unmentioned_cooldown_ms: 10_000,
        effective_unmentioned_cooldown_ms: 10_000,
      },
    });
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_slow_cd',
      team_name: 'team-b',
      require_mention: false,
    });

    // First unmentioned messages in both groups flush at 5s debounce.
    await h.sendGroup({
      chatId: 'oc_fast_cd',
      senderId: 'ou_operator',
      text: 'fast-1',
      mentioned: false,
    });
    await h.sendGroup({
      chatId: 'oc_slow_cd',
      senderId: 'ou_operator',
      text: 'slow-1',
      mentioned: false,
    });
    await h.flushTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(h.submits.filter((s) => s.teamName === 'team-a')).toHaveLength(1);
    expect(h.submits.filter((s) => s.teamName === 'team-b')).toHaveLength(1);

    // Second unmentioned messages: Group 1 flushes after 10s cooldown, Group 2 waits for global 60s!
    await h.sendGroup({
      chatId: 'oc_fast_cd',
      senderId: 'ou_operator',
      text: 'fast-2',
      mentioned: false,
    });
    await h.sendGroup({
      chatId: 'oc_slow_cd',
      senderId: 'ou_operator',
      text: 'slow-2',
      mentioned: false,
    });
    await h.flushTime(10_000);
    expect(h.submits.filter((s) => s.teamName === 'team-a')).toHaveLength(2);
    expect(h.submits.filter((s) => s.teamName === 'team-b')).toHaveLength(1);
    await h.flushTime(50_000);
    expect(h.submits.filter((s) => s.teamName === 'team-b')).toHaveLength(2);

    // Same-Team rebind passing only require_mention preserves 10_000ms AND reports it in the snapshot!
    const rebindAccess = await h.invokeMcp(LEADER_A, 'bind_channel', {
      chat_id: 'oc_fast_cd',
      require_mention: false,
    });
    expect(rebindAccess).toMatchObject({
      ok: true,
      value: {
        unmentioned_cooldown_ms: 10_000,
        effective_unmentioned_cooldown_ms: 10_000,
      },
      text: expect.stringContaining(
        'Unmentioned cooldown: 10000ms (effective=10000ms).',
      ),
    });
    // Plain same-Team rebind omitting ALL whole-group options on a group with an active cooldown override still echoes it.
    const plainSameTeam = await h.invokeMcp(LEADER_A, 'bind_channel', {
      chat_id: 'oc_fast_cd',
    });
    expect(plainSameTeam).toMatchObject({
      ok: true,
      value: {
        unmentioned_cooldown_ms: 10_000,
        effective_unmentioned_cooldown_ms: 10_000,
      },
      text: expect.stringContaining(
        'Unmentioned cooldown: 10000ms (effective=10000ms).',
      ),
    });
    expect(h.session.routing.unmentionedCooldownMsForChat('oc_fast_cd')).toBe(
      10_000,
    );

    // Same-Team exact topic inherits parent 10_000ms; another Team's exact topic stays isolated!
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_fast_cd',
      thread_id: 'omt_same',
      team_name: 'team-a',
    });
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_fast_cd',
      thread_id: 'omt_other',
      team_name: 'team-b',
    });
    expect(
      h.session.routing.unmentionedCooldownMsForTarget({
        kind: 'topic',
        chatId: 'oc_fast_cd',
        threadId: 'omt_same',
      }),
    ).toBe(10_000);
    expect(
      h.session.routing.unmentionedCooldownMsForTarget({
        kind: 'topic',
        chatId: 'oc_fast_cd',
        threadId: 'omt_other',
      }),
    ).toBeUndefined();

    // TeamLeader trying to change whole-group unmentioned_cooldown_ms while another Team owns a topic is refused.
    const blocked = await h.invokeMcp(LEADER_A, 'bind_channel', {
      chat_id: 'oc_fast_cd',
      unmentioned_cooldown_ms: 5_000,
    });
    expect(blocked).toMatchObject({ ok: false });

    // Cross-Team takeover omitting unmentioned_cooldown_ms resets override to inherit AND reports it!
    const takeover = await h.invokeMcp(LEADER_B, 'bind_channel', {
      chat_id: 'oc_fast_cd',
    });
    expect(takeover).toMatchObject({
      ok: true,
      value: {
        unmentioned_cooldown_ms: 'inherit',
        effective_unmentioned_cooldown_ms: 60_000,
      },
      text: expect.stringContaining(
        'Unmentioned cooldown: inherit (effective=60000ms).',
      ),
    });
    expect(
      h.session.routing.unmentionedCooldownMsForChat('oc_fast_cd'),
    ).toBeUndefined();

    // Set override on oc_slow_cd, restart session, verify persistence, then clear with null.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_slow_cd',
      team_name: 'team-b',
      unmentioned_cooldown_ms: 12_000,
    });
    await h.closeSession();

    const h2 = await createHarness({
      stateDir,
      access,
      unmentionedCooldownMs: 60_000,
    });
    expect(h2.session.routing.unmentionedCooldownMsForChat('oc_slow_cd')).toBe(
      12_000,
    );
    const cleared = await h2.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_slow_cd',
      team_name: 'team-b',
      unmentioned_cooldown_ms: null,
    });
    expect(cleared).toMatchObject({
      ok: true,
      value: {
        unmentioned_cooldown_ms: 'inherit',
        effective_unmentioned_cooldown_ms: 60_000,
      },
    });
    expect(
      h2.session.routing.unmentionedCooldownMsForChat('oc_slow_cd'),
    ).toBeUndefined();
    await h2.closeSession();

    // Corrupt unmentioned_cooldown_ms on disk fails loud on initialize.
    const files = (await import('node:fs')).readdirSync(stateDir);
    const routingName = files.find((f) => f.startsWith('feishu-routing.'))!;
    const doc = JSON.parse(
      readFileSync(join(stateDir, routingName), 'utf8'),
    ) as { bindings: Array<Record<string, unknown>> };
    doc.bindings[0]!['unmentioned_cooldown_ms'] = -5;
    await writeFile(join(stateDir, routingName), JSON.stringify(doc));
    await expect(
      createHarness({ stateDir, access, unmentionedCooldownMs: 60_000 }),
    ).rejects.toThrow(/malformed/);
  });

  it('restores Get -> OnIt reactions ONLY on @-mentions when Team COT is off, keeps reminders unchanged, and clears on reply/top-level-reply/failure', async () => {
    const access: DispatcherAccessStateV3 = {
      ...defaultDispatcherAccessState(),
      dm_policy: 'allowlist',
      allow_users: ['ou_operator'],
      group: { policy: 'follow-user', allow_chats: [], require_mention: true },
    };
    let submitResult: JsonValue | undefined;
    const h = await createHarness({
      access,
      onTeamSubmit: async () => submitResult,
    });

    // Group A: require_mention=false -> COT is off by default!
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_cot_off',
      team_name: 'team-a',
      require_mention: false,
    });
    // Group B: standard COT on!
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_cot_on',
      team_name: 'team-b',
    });

    // 1. Unmentioned message in COT-off group -> ZERO reactions even after flush.
    await h.sendGroup({
      chatId: 'oc_cot_off',
      senderId: 'ou_operator',
      messageId: 'om_unm_1',
      text: 'casual unmentioned note',
      mentioned: false,
    });
    await h.flushTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(h.submits).toHaveLength(1);
    expect(h.submits[0]!.reminder).toBe(UNMENTIONED_GROUP_CHANNEL_REMINDER);
    expect(h.bot.reactionOps).toEqual([]);
    expect(h.cot.cards).toHaveLength(0);

    // 2. @-mentioned message in COT-off group -> Get -> OnIt (add-then-cancel), unchanged CHANNEL_REMINDER, zero COT cards.
    await h.sendGroup({
      chatId: 'oc_cot_off',
      senderId: 'ou_operator',
      messageId: 'om_at_1',
      text: 'please check this',
      mentioned: true,
    });
    await h.flushTime(50);
    expect(h.submits.at(-1)!.reminder).toBe(CHANNEL_REMINDER);
    expect(h.cot.cards).toHaveLength(0);
    expect(
      h.bot.reactionOps.map((o) => ({ op: o.op, emoji: o.emoji })),
    ).toEqual([
      { op: 'add', emoji: RECEIVED_REACTION_EMOJI },
      { op: 'add', emoji: IN_PROGRESS_REACTION_EMOJI },
      { op: 'remove', emoji: undefined },
    ]);
    expect(h.bot.reactions).toHaveLength(1);
    expect(h.bot.reactions[0]!.emoji).toBe(IN_PROGRESS_REACTION_EMOJI);

    // Replying to om_at_1 clears OnIt immediately!
    await h.invokeMcp(LEADER_A, 'reply', {
      chat_id: 'oc_cot_off',
      message_id: 'om_at_1',
      text: 'done!',
    });
    await h.flushTime(50);
    expect(h.bot.reactions).toHaveLength(0);

    // 3. Second @-mention in COT-off group with top-level reply (no message_id) clears OnIt!
    await h.sendGroup({
      chatId: 'oc_cot_off',
      senderId: 'ou_operator',
      messageId: 'om_at_2',
      text: 'second check',
      mentioned: true,
    });
    await h.flushTime(50);
    expect(h.bot.reactions).toHaveLength(1);
    expect(h.bot.reactions[0]!.emoji).toBe(IN_PROGRESS_REACTION_EMOJI);

    await h.invokeMcp(LEADER_A, 'reply', {
      chat_id: 'oc_cot_off',
      text: 'top-level reply without message_id',
    });
    await h.flushTime(50);
    expect(h.bot.reactions).toHaveLength(0);

    // 4. @-mention in COT-on group -> COT card opens, ZERO reactions added!
    const opsBeforeCotOn = h.bot.reactionOps.length;
    await h.sendGroup({
      chatId: 'oc_cot_on',
      senderId: 'ou_operator',
      messageId: 'om_cot_on_1',
      text: 'normal work',
      mentioned: true,
    });
    await h.flushTime(100);
    expect(h.cot.cards.length).toBeGreaterThan(0);
    expect(h.bot.reactionOps.length).toBe(opsBeforeCotOn);

    // 5. Explicit /cot off on Team B -> now @-mention gets Get -> OnIt, and rejected submit clears Get!
    await h.sendGroup({
      chatId: 'oc_cot_on',
      senderId: 'ou_operator',
      text: '/cot off',
      mentioned: true,
    });
    submitResult = {
      status: 'failed',
      error: { code: 'BUSY', message: 'busy' },
    };
    await h.sendGroup({
      chatId: 'oc_cot_on',
      senderId: 'ou_operator',
      messageId: 'om_cot_off_fail',
      text: 'will fail',
      mentioned: true,
    });
    await h.flushTime(50);
    expect(h.bot.reactions).toHaveLength(0);
    const failOps = h.bot.reactionOps.filter(
      (o) => o.messageId === 'om_cot_off_fail',
    );
    expect(failOps.map((o) => ({ op: o.op, emoji: o.emoji }))).toEqual([
      { op: 'add', emoji: RECEIVED_REACTION_EMOJI },
      { op: 'remove', emoji: undefined },
    ]);

    await h.closeSession();
  });

  it('preserves per-binding cooldown across pipeline restore when global cooldown is 0, and handles duplicate/retry/overlapping-turn reactions cleanly', async () => {
    const access: DispatcherAccessStateV3 = {
      ...defaultDispatcherAccessState(),
      dm_policy: 'allowlist',
      allow_users: ['ou_operator'],
      group: { policy: 'follow-user', allow_chats: [], require_mention: true },
    };
    let submitHandler:
      | ((
          teamName: string,
          payload: Record<string, unknown>,
        ) => Promise<JsonValue | undefined>)
      | null = null;
    const h = await createHarness({
      access,
      unmentionedCooldownMs: 0,
      onTeamSubmit: async (teamName, payload) =>
        submitHandler ? submitHandler(teamName, payload) : undefined,
    });

    // 1. Pipeline restore preserves binding-level 30s cooldown even when global cooldown is 0.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_restore_cd',
      team_name: 'team-a',
      trust_group: true,
      require_mention: false,
      unmentioned_cooldown_ms: 30_000,
    });
    await h.sendGroup({
      chatId: 'oc_restore_cd',
      threadId: 'omt_restore_topic',
      senderId: 'ou_operator',
      messageId: 'om_op_u1',
      text: 'operator unmentioned',
      mentioned: false,
    });

    // Stranger sends a carrying @-mention in the same inherited topic; while its chat-mode lookup is paused we revoke trust_group.
    const pauseMention = deferred<void>();
    const mentionEntered = deferred<void>();
    h.bot.setChatMode('oc_restore_cd', 'group');
    const origGetChatMode = h.bot.getChatMode!.bind(h.bot);
    let pausedOnce = false;
    h.bot.getChatMode = async (chatId: string) => {
      if (!pausedOnce && chatId === 'oc_restore_cd') {
        pausedOnce = true;
        mentionEntered.resolve();
        await pauseMention.promise;
      }
      return origGetChatMode(chatId);
    };

    const strangerMention = h.sendGroup({
      chatId: 'oc_restore_cd',
      threadId: 'omt_restore_topic',
      senderId: 'ou_stranger',
      messageId: 'om_stranger_m',
      text: 'stranger mention',
      mentioned: true,
    });
    await mentionEntered.promise;
    // Revoke trust_group while preserving unmentioned_cooldown_ms=30_000 (onRouteChanged clears cooldown map,
    // then stranger's mention fails auth and restores operator's message!).
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_restore_cd',
      team_name: 'team-a',
      trust_group: false,
      require_mention: false,
    });
    pauseMention.resolve();
    await strangerMention;
    h.bot.getChatMode = origGetChatMode;

    // Restored operator message flushes at 5s debounce.
    await h.flushTime(DEFAULT_UNMENTIONED_DEBOUNCE_MS);
    expect(h.submits).toHaveLength(1);

    // Next operator unmentioned message in the same topic MUST wait 30s cooldown (not 5s global=0)!
    await h.sendGroup({
      chatId: 'oc_restore_cd',
      threadId: 'omt_restore_topic',
      senderId: 'ou_operator',
      messageId: 'om_op_u2',
      text: 'operator follow-up',
      mentioned: false,
    });
    await h.flushTime(10_000);
    expect(h.submits).toHaveLength(1);
    await h.flushTime(20_000);
    expect(h.submits).toHaveLength(2);

    // 2. Duplicate delivery must NOT clear live OnIt; failed submit retry MUST still get Get -> OnIt;
    //    and Turn A's turn.ended while Turn B is awaiting teamSubmit must NOT clear Turn B's Get!
    const seen = new Set<string>();
    const turnBGate = deferred<void>();
    const turnBEntered = deferred<void>();
    let failRetryOnce = true;
    submitHandler = async (_teamName, payload) => {
      const sourceId = String(payload['source_id'] ?? '');
      if (sourceId === 'om_retry_same' && failRetryOnce) {
        failRetryOnce = false;
        return { status: 'failed', error: { code: 'BUSY', message: 'busy' } };
      }
      if (sourceId === 'om_turn_b') {
        turnBEntered.resolve();
        await turnBGate.promise;
      }
      if (seen.has(sourceId)) {
        return { status: 'duplicate' };
      }
      seen.add(sourceId);
      return { status: 'submitted', turn_id: `turn-${sourceId}` };
    };

    // 2a. Duplicate keeps live OnIt.
    await h.sendGroup({
      chatId: 'oc_restore_cd',
      senderId: 'ou_operator',
      messageId: 'om_dup_live',
      text: 'first delivery',
      mentioned: true,
    });
    await h.flushTime(50);
    expect(
      h.bot.reactions
        .filter((r) => r.messageId === 'om_dup_live')
        .map((r) => r.emoji),
    ).toEqual([IN_PROGRESS_REACTION_EMOJI]);

    // Redeliver same messageId -> duplicate -> live OnIt remains!
    await h.sendGroup({
      chatId: 'oc_restore_cd',
      senderId: 'ou_operator',
      messageId: 'om_dup_live',
      text: 'first delivery',
      mentioned: true,
    });
    await h.flushTime(50);
    expect(
      h.bot.reactions
        .filter((r) => r.messageId === 'om_dup_live')
        .map((r) => r.emoji),
    ).toEqual([IN_PROGRESS_REACTION_EMOJI]);

    // 2b. Failed admission clears Get, retry succeeds with Get -> OnIt.
    await h.sendGroup({
      chatId: 'oc_restore_cd',
      senderId: 'ou_operator',
      messageId: 'om_retry_same',
      text: 'retryable',
      mentioned: true,
    });
    await h.flushTime(50);
    expect(
      h.bot.reactions.filter((r) => r.messageId === 'om_retry_same'),
    ).toHaveLength(0);

    await h.sendGroup({
      chatId: 'oc_restore_cd',
      senderId: 'ou_operator',
      messageId: 'om_retry_same',
      text: 'retryable',
      mentioned: true,
    });
    await h.flushTime(50);
    expect(
      h.bot.reactions
        .filter((r) => r.messageId === 'om_retry_same')
        .map((r) => r.emoji),
    ).toEqual([IN_PROGRESS_REACTION_EMOJI]);

    // 2c. Turn A replies (top-level) while Turn B has Get and awaits teamSubmit -> Turn A's OnIt clears, Turn B upgrades to OnIt!
    const turnBPromise = h.sendGroup({
      chatId: 'oc_restore_cd',
      senderId: 'ou_operator',
      messageId: 'om_turn_b',
      text: 'next turn',
      mentioned: true,
    });
    await turnBEntered.promise;
    await vi.advanceTimersByTimeAsync(50);
    expect(
      h.bot.reactions
        .filter((r) => r.messageId === 'om_turn_b')
        .map((r) => r.emoji),
    ).toEqual([RECEIVED_REACTION_EMOJI]);

    // Turn A replies top-level (and display turn.ended fires) while Turn B is still awaiting teamSubmit!
    await h.invokeMcp(LEADER_A, 'reply', {
      chat_id: 'oc_restore_cd',
      text: 'finished previous messages',
    });
    h.emitCore(
      activity(
        { teammateName: 'leader-a', role: 'team_leader', teamName: 'team-a' },
        {
          kind: 'turn.ended',
          status: 'completed',
          reason: null,
          occurredAt: Date.now(),
        },
      ),
    );
    await vi.advanceTimersByTimeAsync(50);
    // Previous in-progress reactions cleared, Turn B's pending Get survived!
    expect(
      h.bot.reactions.filter((r) => r.messageId === 'om_dup_live'),
    ).toHaveLength(0);
    expect(
      h.bot.reactions.filter((r) => r.messageId === 'om_retry_same'),
    ).toHaveLength(0);
    expect(
      h.bot.reactions
        .filter((r) => r.messageId === 'om_turn_b')
        .map((r) => r.emoji),
    ).toEqual([RECEIVED_REACTION_EMOJI]);

    turnBGate.resolve();
    await turnBPromise;
    await h.flushTime(50);
    expect(
      h.bot.reactions
        .filter((r) => r.messageId === 'om_turn_b')
        .map((r) => r.emoji),
    ).toEqual([IN_PROGRESS_REACTION_EMOJI]);

    // 2d. Fast-completing turn that replies BEFORE teamSubmit resolves with `submitted`:
    //     reply-wins clears Get and suppresses late OnIt!
    submitHandler = async (_teamName, payload) => {
      const sourceId = String(payload['source_id'] ?? '');
      await h.invokeMcp(LEADER_A, 'reply', {
        chat_id: 'oc_restore_cd',
        message_id: sourceId,
        text: 'fast reply before submit resolves',
      });
      return { status: 'submitted', turn_id: `turn-${sourceId}` };
    };
    await h.sendGroup({
      chatId: 'oc_restore_cd',
      senderId: 'ou_operator',
      messageId: 'om_fast_reply',
      text: 'fast turn with reply',
      mentioned: true,
    });
    await h.flushTime(50);
    expect(
      h.bot.reactions.filter((r) => r.messageId === 'om_fast_reply'),
    ).toHaveLength(0);
    expect(
      h.bot.reactionOps.some(
        (o) =>
          o.messageId === 'om_fast_reply' &&
          o.op === 'add' &&
          o.emoji === IN_PROGRESS_REACTION_EMOJI,
      ),
    ).toBe(false);

    // 2e. While Turn A is actively running (`OnIt`), Message B's admission fails and Core publishes
    //     `turn.ended` (`failed`) for B -> B's `Get` clears, Turn A's live `OnIt` remains intact until A replies!
    submitHandler = async (_teamName, payload) => {
      const sourceId = String(payload['source_id'] ?? '');
      h.emitCore(
        input(
          { teammateName: 'leader-a', role: 'team_leader', teamName: 'team-a' },
          sourceId,
          'feishu',
          sourceId,
        ),
      );
      if (sourceId === 'om_b_fail_adm') {
        h.emitCore(
          activity(
            {
              teammateName: 'leader-a',
              role: 'team_leader',
              teamName: 'team-a',
            },
            {
              kind: 'turn.ended',
              status: 'failed',
              reason: 'model unavailable',
              occurredAt: Date.now(),
            },
          ),
        );
        return {
          status: 'failed',
          error: { code: 'RUNTIME_ERROR', message: 'model unavailable' },
        };
      }
      return { status: 'submitted', turn_id: `turn-${sourceId}` };
    };
    await h.sendGroup({
      chatId: 'oc_restore_cd',
      senderId: 'ou_operator',
      messageId: 'om_a_running',
      text: 'turn A',
      mentioned: true,
    });
    await h.flushTime(50);
    expect(
      h.bot.reactions
        .filter((r) => r.messageId === 'om_a_running')
        .map((r) => r.emoji),
    ).toEqual([IN_PROGRESS_REACTION_EMOJI]);

    await h.sendGroup({
      chatId: 'oc_restore_cd',
      senderId: 'ou_operator',
      messageId: 'om_b_fail_adm',
      text: 'turn B fails admission',
      mentioned: true,
    });
    await h.flushTime(50);
    // B cleared, A STILL shows OnIt!
    expect(
      h.bot.reactions.filter((r) => r.messageId === 'om_b_fail_adm'),
    ).toHaveLength(0);
    expect(
      h.bot.reactions
        .filter((r) => r.messageId === 'om_a_running')
        .map((r) => r.emoji),
    ).toEqual([IN_PROGRESS_REACTION_EMOJI]);

    // When Turn A replies, A's OnIt clears cleanly.
    await h.invokeMcp(LEADER_A, 'reply', {
      chat_id: 'oc_restore_cd',
      message_id: 'om_a_running',
      text: 'turn A answer',
    });
    await h.flushTime(50);
    expect(
      h.bot.reactions.filter((r) => r.messageId === 'om_a_running'),
    ).toHaveLength(0);

    await h.closeSession();
  });

  it('preserves pending unmentioned messages on same-Team cooldown-only/no-op rebind, keeps Get on uncertain submit outcomes, and clears Space topic OnIt on implicit reply/sendCard', async () => {
    const access: DispatcherAccessStateV3 = {
      ...defaultDispatcherAccessState(),
      dm_policy: 'allowlist',
      allow_users: ['ou_operator'],
      group: { policy: 'follow-user', allow_chats: [], require_mention: true },
    };
    let submitHandler:
      | ((
          teamName: string,
          payload: Record<string, unknown>,
        ) => Promise<JsonValue>)
      | undefined;
    const h = await createHarness({
      access,
      unmentionedCooldownMs: 60_000,
      onTeamSubmit: async (teamName, payload) =>
        submitHandler !== undefined
          ? await submitHandler(teamName, payload)
          : undefined,
    });

    // 1. Same-Team cooldown-only rebind and no-op repeated bind preserve buffered unmentioned messages.
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_preserve_cd',
      team_name: 'team-a',
      require_mention: false,
      unmentioned_cooldown_ms: 60_000,
    });
    await h.sendGroup({
      chatId: 'oc_preserve_cd',
      senderId: 'ou_operator',
      messageId: 'om_p1',
      text: 'buffered before rebind',
      mentioned: false,
    });
    // No-op repeated bind + cooldown-only update during the 5s debounce window must NOT drop om_p1!
    await h.flushTime(2_000);
    await h.invokeMcp(LEADER_A, 'bind_channel', {
      chat_id: 'oc_preserve_cd',
    });
    await h.invokeMcp(LEADER_A, 'bind_channel', {
      chat_id: 'oc_preserve_cd',
      unmentioned_cooldown_ms: 15_000,
    });
    await h.flushTime(3_500);
    expect(
      h.submits.some((s) => s.text.includes('buffered before rebind')),
    ).toBe(true);

    // Next unmentioned message respects the updated 15s cooldown (not dropped, not 60s).
    await h.sendGroup({
      chatId: 'oc_preserve_cd',
      senderId: 'ou_operator',
      messageId: 'om_p2',
      text: 'second batch after cooldown update',
      mentioned: false,
    });
    await h.flushTime(14_000);
    expect(
      h.submits.some((s) =>
        s.text.includes('second batch after cooldown update'),
      ),
    ).toBe(false);
    await h.flushTime(2_000);
    expect(
      h.submits.some((s) =>
        s.text.includes('second batch after cooldown update'),
      ),
    ).toBe(true);

    // 2. Uncertain submit outcomes (`ambiguous`, non-shutdown `error`, thrown exception) keep `Get`
    //    instead of aborting it, and clear cleanly when the Team replies (direct or top-level).
    submitHandler = async () => ({
      status: 'ambiguous',
      error: { code: 'TIMEOUT', message: 'response timed out' },
    });
    await h.sendGroup({
      chatId: 'oc_preserve_cd',
      senderId: 'ou_operator',
      messageId: 'om_ambig',
      text: 'ambiguous mention',
      mentioned: true,
    });
    await h.flushTime(50);
    expect(
      h.bot.reactions
        .filter((r) => r.messageId === 'om_ambig')
        .map((r) => r.emoji),
    ).toEqual([RECEIVED_REACTION_EMOJI]);

    submitHandler = async () => {
      throw new Error('transient rpc disconnect');
    };
    await h.sendGroup({
      chatId: 'oc_preserve_cd',
      senderId: 'ou_operator',
      messageId: 'om_throw',
      text: 'thrown mention',
      mentioned: true,
    });
    await h.flushTime(50);
    expect(
      h.bot.reactions
        .filter((r) => r.messageId === 'om_throw')
        .map((r) => r.emoji),
    ).toEqual([RECEIVED_REACTION_EMOJI]);

    // Top-level Team reply clears BOTH settled uncertain `Get` receipts!
    await h.invokeMcp(LEADER_A, 'reply', {
      chat_id: 'oc_preserve_cd',
      text: 'answered both',
    });
    await h.flushTime(50);
    expect(
      h.bot.reactions.filter(
        (r) => r.messageId === 'om_ambig' || r.messageId === 'om_throw',
      ),
    ).toHaveLength(0);

    // 3. Collaboration Space topic reply omitting `message_id` (rewritten to root_message_id by resolveTarget)
    //    still clears OnIt on other @-mentioned messages in that topic (for both reply and ask_user_question card).
    submitHandler = undefined;
    await h.invokeMcp(DISPATCHER, 'bind_space', {
      chat_id: 'oc_space_rx',
      space_name: 'space-rx',
      leader_agent_runtime: 'codex',
    });
    await h.invokeMcp(DISPATCHER, 'bind_channel', {
      chat_id: 'oc_space_rx',
      thread_id: 'omt_space_1',
      team_name: 'team-a',
    });
    await h.session.routing.fillTopicRoot(
      { kind: 'topic', chatId: 'oc_space_rx', threadId: 'omt_space_1' },
      'om_space_root',
    );
    await h.session.routing.setCotPreference('team-a', 'off');
    h.bot.setChatMode('oc_space_rx', 'topic');

    await h.sendGroup({
      chatId: 'oc_space_rx',
      threadId: 'omt_space_1',
      senderId: 'ou_operator',
      messageId: 'om_space_m1',
      text: 'topic mention 1',
      mentioned: true,
    });
    await h.sendGroup({
      chatId: 'oc_space_rx',
      threadId: 'omt_space_1',
      senderId: 'ou_operator',
      messageId: 'om_space_m2',
      text: 'topic mention 2',
      mentioned: true,
    });
    await h.flushTime(50);
    expect(
      h.bot.reactions
        .filter(
          (r) => r.messageId === 'om_space_m1' || r.messageId === 'om_space_m2',
        )
        .map((r) => `${r.messageId}:${r.emoji}`)
        .sort(),
    ).toEqual(['om_space_m1:OnIt', 'om_space_m2:OnIt']);

    // Explicit reply to om_space_m1 clears ONLY om_space_m1, leaving om_space_m2 intact.
    await h.invokeMcp(LEADER_A, 'reply', {
      chat_id: 'oc_space_rx',
      message_id: 'om_space_m1',
      text: 'direct reply to m1',
    });
    await h.flushTime(50);
    expect(
      h.bot.reactions
        .filter(
          (r) => r.messageId === 'om_space_m1' || r.messageId === 'om_space_m2',
        )
        .map((r) => `${r.messageId}:${r.emoji}`),
    ).toEqual(['om_space_m2:OnIt']);

    // Implicit Space topic reply (no message_id -> resolveTarget rewrites to om_space_root) MUST clear om_space_m2!
    await h.invokeMcp(LEADER_A, 'reply', {
      chat_id: 'oc_space_rx',
      text: 'topic reply without message_id',
    });
    await h.flushTime(50);
    expect(
      h.bot.reactions.filter((r) => r.messageId === 'om_space_m2'),
    ).toHaveLength(0);

    // Same for non-background sendCard (ask_user_question omitting message_id in a Space topic).
    await h.sendGroup({
      chatId: 'oc_space_rx',
      threadId: 'omt_space_1',
      senderId: 'ou_operator',
      messageId: 'om_space_m3',
      text: 'topic mention 3',
      mentioned: true,
    });
    await h.flushTime(50);
    expect(
      h.bot.reactions
        .filter((r) => r.messageId === 'om_space_m3')
        .map((r) => r.emoji),
    ).toEqual([IN_PROGRESS_REACTION_EMOJI]);

    await h.invokeMcp(LEADER_A, 'ask_user_question', {
      chat_id: 'oc_space_rx',
      questions: [
        {
          header: 'Confirm',
          question: 'Proceed?',
          options: [
            { label: 'Yes', description: 'Continue' },
            { label: 'No', description: 'Stop' },
          ],
        },
      ],
    });
    await h.flushTime(50);
    expect(
      h.bot.reactions.filter((r) => r.messageId === 'om_space_m3'),
    ).toHaveLength(0);

    await h.closeSession();
  });
});

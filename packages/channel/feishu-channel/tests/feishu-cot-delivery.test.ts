/**
 * The COT contract at the seam where a real Feishu inbound becomes a card.
 *
 * `feishu-cot.test.ts` drives the adapter and its session seam directly. This
 * file goes one layer out, through `FeishuChannelSession` itself, because three
 * parts of the contract are only true if the *session* wires them that way:
 *
 *  - a submitted turn's anchor is the visible message that produced it,
 *  - the one proven-no-admission fallback carries that same anchor to the
 *    Dispatcher, so the operator's card appears under their own message
 *    whichever recipient ends up answering,
 *  - a Reply is outbound only: its receipt never creates, replaces, or retires
 *    an anchor and never touches an open card.
 *
 * Every identifier here is a placeholder.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChannelCoreEvent,
  ChannelCorePort,
  ChannelEventSubscription,
  DreamuxLogger,
  JsonValue,
  RuntimeActivity,
  TeammateActivityEvent,
  TeammateInputEvent,
} from '@excitedjs/dreamux-types';

import { FeishuChannelSession } from '../src/session/session.js';
import { FEISHU_COT_OPENING_LABELS } from '../src/cot/card.js';
import { createFeishuBot } from '../src/bot.js';
import { FeishuInboundRouter } from '../src/inbound/router.js';
import type { FeishuTeamSubmitter } from '../src/session/submitter.js';
import type { FeishuChatSubmission } from '../src/feishu-submit.js';
import { defaultDispatcherAccessState } from '../src/access/state.js';
import { replyDef } from '../src/tools/messaging-tools.js';
import { chatTarget } from '../src/routing/target.js';
import {
  createFakeFeishuBot,
  type FakeFeishuBot,
} from './helpers/fake-feishu-bot.js';
import {
  cotTerminal,
  cotTexts,
  createFakeCotClient,
  type FakeCotCard,
  type FakeCotClient,
} from './helpers/fake-feishu-cot.js';

// Capture only the real submitter the session constructs; no production seam is added.
const createdSubmitters = vi.hoisted(() => [] as FeishuTeamSubmitter[]);
vi.mock('../src/bot.js', () => ({ createFeishuBot: vi.fn() }));
vi.mock('../src/session/submitter.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/session/submitter.js')>();
  return {
    FeishuTeamSubmitter: class extends actual.FeishuTeamSubmitter {
      constructor(
        ...args: ConstructorParameters<typeof actual.FeishuTeamSubmitter>
      ) {
        super(...args);
        createdSubmitters.push(this);
      }
    },
  };
});
const submitters = new WeakMap<FeishuChannelSession, FeishuTeamSubmitter>();
const bots = new WeakMap<FeishuChannelSession, FakeFeishuBot>();
function submit(
  session: FeishuChannelSession,
  teamName: string | null,
  submission: FeishuChatSubmission,
) {
  return submitters.get(session)!.submit(teamName, submission, null);
}
async function deliver(
  session: FeishuChannelSession,
  input: Parameters<FeishuInboundRouter['deliver']>[0],
) {
  const bot = bots.get(session)!;
  const target = input.target;
  writeFileSync(
    join(dir, 'access.json'),
    JSON.stringify({
      ...defaultDispatcherAccessState(),
      allow_users: ['human'],
      group: {
        policy: 'allowlist',
        allow_chats: [target.chatId],
        require_mention: true,
      },
    }),
  );
  const delivered = vi.spyOn(FeishuInboundRouter.prototype, 'deliver');
  await session.start();
  await bot.inject({
    messageId: input.submission.anchor.messageId,
    chatId: target.chatId,
    chatType: target.kind === 'p2p' ? 'p2p' : 'group',
    ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
    senderId: 'human',
    senderType: 'user',
    senderName: 'Human',
    messageType: 'text',
    rawContent: JSON.stringify({ text: `@_user_1 ${input.submission.text}` }),
    text: `@_user_1 ${input.submission.text}`,
    resources: [],
    mentions: [
      { key: '@_user_1', name: 'Dreamux', id: { open_id: bot.botOpenId! } },
    ],
    createTime: '1',
    raw: {},
  });
  await session.lifecycle.drain();
  expect(delivered).toHaveBeenCalledOnce();
  return delivered.mock.results[0]!.value;
}

function expectOpeningTexts(
  card: FakeCotCard,
  expectedAfterOpening: readonly string[],
): void {
  const texts = cotTexts(card);
  expect(FEISHU_COT_OPENING_LABELS).toContain(texts[0]);
  expect(texts.slice(1)).toEqual(expectedAfterOpening);
}

let dir: string;
let attachDir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dreamux-feishu-cot-state-'));
  attachDir = mkdtempSync(join(tmpdir(), 'dreamux-feishu-cot-attach-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
  rmSync(attachDir, { recursive: true, force: true });
});

const silentLog: DreamuxLogger = {
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
  trace: () => undefined,
  child: () => silentLog,
};

interface FakePort {
  port: ChannelCorePort;
  emit(event: ChannelCoreEvent): void;
}

function fakePort(
  invoke: (
    command: string,
    payload: JsonValue,
    emit: (event: ChannelCoreEvent) => void,
  ) => Promise<JsonValue>,
): FakePort {
  const listeners: Array<(event: ChannelCoreEvent) => void | Promise<void>> =
    [];
  const emit = (event: ChannelCoreEvent): void => {
    for (const listener of listeners) void listener(event);
  };
  return {
    port: {
      invoke: {
        invoke: async (command, payload) => invoke(command, payload, emit),
      },
      events: {
        subscribe(listener): ChannelEventSubscription {
          listeners.push(listener);
          return { unsubscribe: () => undefined };
        },
      },
    },
    emit,
  };
}

function newSession(
  bot: FakeFeishuBot,
  channelId: string,
): FeishuChannelSession {
  vi.mocked(createFeishuBot).mockReturnValueOnce(bot);
  const session = new FeishuChannelSession({
    dispatcherId: 'disp-cot',
    channelId,
    appId: 'app-1',
    appSecret: '',
    stateDir: dir,
    attachmentCacheDir: attachDir,
    log: silentLog,
  });
  submitters.set(session, createdSubmitters.pop()!);
  bots.set(session, bot);
  return session;
}

function teamClosedError(): Error & { code: string } {
  const err = new Error('team is closed') as Error & { code: string };
  err.code = 'TEAM_CLOSED';
  return err;
}

function scopeOf(recipient: 'dispatcher' | 'leader') {
  return {
    schemaVersion: 1 as const,
    teammateName:
      recipient === 'dispatcher' ? 'dispatcher-agent' : 'alpha-leader',
    role: (recipient === 'dispatcher' ? 'dispatcher' : 'team_leader') as
      'dispatcher' | 'team_leader',
    teamName: recipient === 'dispatcher' ? null : 'alpha',
  };
}

/** The `teammate.input` Core publishes while a submit Command still runs. */
function inputEvent(
  recipient: 'dispatcher' | 'leader',
  content: string,
  sourceId: string | null = null,
  source = 'feishu',
): TeammateInputEvent {
  return {
    ...scopeOf(recipient),
    kind: 'teammate.input',
    occurredAt: 1_700_000_000_000,
    source,
    sourceId: sourceId,
    content,
    notice: null,
  };
}

function activityEvent(
  recipient: 'dispatcher' | 'leader',
  activity: RuntimeActivity,
): TeammateActivityEvent {
  return {
    ...scopeOf(recipient),
    kind: 'teammate.activity',
    occurredAt: 1_700_000_000_001,
    activity,
  };
}

function assistantMessage(
  eventId: string,
  recipient: 'dispatcher' | 'leader',
  content: string,
): TeammateActivityEvent {
  return activityEvent(recipient, {
    kind: 'assistant.message',
    occurredAt: 1,
    id: `event-${eventId}`,
    text: content,
  });
}

function sourceIdOf(payload: JsonValue): string {
  const sourceId = (payload as Record<string, unknown>)['source_id'];
  if (typeof sourceId !== 'string') throw new Error('missing fixture sourceId');
  return sourceId;
}

function nativeEnd(
  recipient: 'dispatcher' | 'leader',
  status: 'completed' | 'failed' | 'interrupted' = 'completed',
  reason: string | null = null,
): TeammateActivityEvent {
  return activityEvent(recipient, {
    kind: 'turn.ended',
    occurredAt: 1,
    status,
    reason,
  });
}

/** A runtime's cumulative token counters, exactly as projection publishes them. */
function tokenUsage(
  recipient: 'dispatcher' | 'leader',
  eventId: string,
  context: Extract<RuntimeActivity, { kind: 'token.usage' }>['context'],
): TeammateActivityEvent {
  return activityEvent(recipient, {
    kind: 'token.usage',
    occurredAt: 1,
    id: eventId,
    inputTokens: 28_568,
    outputTokens: 69,
    context,
  });
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline)
      throw new Error('waitFor: condition never became true');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

interface Harness {
  readonly bot: FakeFeishuBot;
  readonly session: FeishuChannelSession;
  readonly cot: FakeCotClient;
  readonly port: FakePort;
}

async function harness(
  channelId: string,
  invoke: (
    command: string,
    payload: JsonValue,
    emit: (event: ChannelCoreEvent) => void,
  ) => Promise<JsonValue>,
): Promise<Harness> {
  const bot = createFakeFeishuBot();
  const cot = createFakeCotClient();
  bot.setCot(cot);
  const session = newSession(bot, channelId);
  const port = fakePort(invoke);
  await session.initialize(port.port);
  return { bot, session, cot, port };
}

describe('FeishuChannelSession COT — the anchor is the visible inbound message', () => {
  it('opens normally without an unknown-outcome line, and closes on the native end', async () => {
    const { session, cot, port } = await harness(
      'chan-cot-anchor',
      async (command, payload, emit) => {
        if (command !== 'dispatcher.submit')
          throw new Error(`unexpected ${command}`);
        emit(inputEvent('dispatcher', 'hello', sourceIdOf(payload)));
        return { status: 'submitted', turn_id: 'turn-1' };
      },
    );

    await submit(session, null, {
      kind: 'chat',
      attrs: {},
      text: 'hello',
      reminder: '',
      sourceId: 'om_user_1',
      anchor: {
        chatId: 'oc_dm',
        messageId: 'om_user_1',
        target: chatTarget('oc_dm', 'p2p'),
      },
    });
    await waitFor(() => cot.cards.length === 1);
    await waitFor(() => cotTexts(cot.cards[0]!).length === 1);

    expect(cot.cards[0]!.chatId).toBe('oc_dm');
    expect(cot.cards[0]!.originMessageId).toBe('om_user_1');
    expectOpeningTexts(cot.cards[0]!, []);

    port.emit(assistantMessage('turn-1', 'dispatcher', 'the answer'));
    port.emit(nativeEnd('dispatcher'));
    await waitFor(() => cotTerminal(cot.cards[0]!) !== null);

    expectOpeningTexts(cot.cards[0]!, ['the answer']);
    expect(cotTerminal(cot.cards[0]!)).toBe('done');

    port.emit(inputEvent('dispatcher', 'task body', 'task-source', 'task'));
    await waitFor(() => cot.cards.length === 2);
    expect(cotTexts(cot.cards[1]!)).toEqual(['task body']);

    await session.close();
  });

  it('completes one predecessor and opens exactly one successor for a second inbound', async () => {
    let submissionIndex = 0;
    const { session, cot, port } = await harness(
      'chan-cot-successor',
      async (command, payload, emit) => {
        if (command !== 'dispatcher.submit')
          throw new Error(`unexpected ${command}`);
        submissionIndex += 1;
        const turnId = `turn-${submissionIndex}`;
        emit(
          inputEvent(
            'dispatcher',
            `body ${submissionIndex}`,
            sourceIdOf(payload),
          ),
        );
        return { status: 'submitted', turn_id: turnId };
      },
    );

    await submit(session, null, {
      kind: 'chat',
      attrs: {},
      text: 'body 1',
      reminder: '',
      sourceId: 'message-one',
      anchor: {
        chatId: 'chat-dm',
        messageId: 'message-one',
        target: chatTarget('chat-dm', 'p2p'),
      },
    });
    await waitFor(() => cot.cards.length === 1);
    port.emit(assistantMessage('turn-1', 'dispatcher', 'first answer'));
    await waitFor(() => cotTexts(cot.cards[0]!).length === 2);

    await submit(session, null, {
      kind: 'chat',
      attrs: {},
      text: 'body 2',
      reminder: '',
      sourceId: 'message-two',
      anchor: {
        chatId: 'chat-dm',
        messageId: 'message-two',
        target: chatTarget('chat-dm', 'p2p'),
      },
    });
    await waitFor(() => cot.cards.length === 2);
    await waitFor(() => cotTerminal(cot.cards[0]!) === 'done');

    expect(cot.cards).toHaveLength(2);
    expect(cot.cards.map((card) => card.originMessageId)).toEqual([
      'message-one',
      'message-two',
    ]);
    expect(cot.cards.map(cotTerminal)).toEqual(['done', null]);
    expectOpeningTexts(cot.cards[0]!, ['first answer']);
    expectOpeningTexts(cot.cards[1]!, []);

    await session.close();
  });

  it('keeps the existing open card undisturbed when Core deduplicates a repeated submission', async () => {
    let invocation = 0;
    const { session, cot, port } = await harness(
      'chan-cot-duplicate',
      async (command, payload, emit): Promise<JsonValue> => {
        if (command !== 'dispatcher.submit')
          throw new Error(`unexpected ${command}`);
        invocation += 1;
        if (invocation === 2) return { status: 'duplicate' };
        emit(inputEvent('dispatcher', 'hello', sourceIdOf(payload)));
        return { status: 'submitted', turn_id: 'turn-original' };
      },
    );
    const submission = {
      kind: 'chat',
      attrs: {},
      text: 'hello',
      reminder: '',
      sourceId: 'message-repeat',
      anchor: {
        chatId: 'chat-dm',
        messageId: 'message-repeat',
        target: chatTarget('chat-dm', 'p2p'),
      },
    } as const;

    await submit(session, null, submission);
    await waitFor(() => cot.cards.length === 1);
    port.emit(
      assistantMessage('turn-original-1', 'dispatcher', 'before repeat'),
    );
    await waitFor(() => cotTexts(cot.cards[0]!).length === 2);

    const outcome = await submit(session, null, submission);
    expect(outcome).toEqual({ status: 'duplicate' });
    // Core never emits `teammate.input` for a duplicate, so the existing card
    // stays open and undisturbed — no ghost replacement card is opened.
    expect(cot.cards).toHaveLength(1);
    expect(cotTerminal(cot.cards[0]!)).toBeNull();

    port.emit(
      assistantMessage('turn-original-2', 'dispatcher', 'after repeat'),
    );
    await waitFor(() => cotTexts(cot.cards[0]!).length === 3);
    expect(cot.cards).toHaveLength(1);
    expectOpeningTexts(cot.cards[0]!, ['before repeat', 'after repeat']);

    await session.close();
  });

  it('opens a single card on the Dispatcher without a ghost Team card when a proven-stale route falls back', async () => {
    const submitCommands: string[] = [];
    const { session, cot, port, bot } = await harness(
      'chan-cot-fallback',
      async (command, payload, emit) => {
        if (command !== 'team.submit' && command !== 'dispatcher.submit') {
          throw new Error(`unexpected ${command}`);
        }
        submitCommands.push(command);
        const p = payload as Record<string, unknown>;
        // The stored route names a Team that is closed: proven no admission.
        if (command === 'team.submit' && p['team_name'] !== undefined) {
          throw teamClosedError();
        }
        emit(inputEvent('dispatcher', 'hello', sourceIdOf(payload)));
        return { status: 'submitted', turn_id: 'turn-fallback' };
      },
    );
    await session.routing.bind({
      target: chatTarget('oc_group', 'group'),
      teamName: 'closing-team',
      display: null,
      rootMessageId: null,
      spaceId: null,
    });

    const outcome = await deliver(session, {
      target: chatTarget('oc_group', 'group'),
      canProvision: false,
      submission: {
        kind: 'chat',
        attrs: {},
        text: 'hello',
        reminder: '',
        sourceId: 'om_user_1',
        anchor: {
          chatId: 'oc_group',
          messageId: 'om_user_1',
          target: chatTarget('oc_group', 'group'),
        },
      },
    });
    expect(outcome).toEqual({ status: 'submitted', turnId: 'turn-fallback' });
    await waitFor(() => cot.cards.length === 1);

    // The refused Team never opened a ghost card; only the Dispatcher opens a
    // single card under `om_user_1`.
    expect(cot.cards).toHaveLength(1);
    expect(cot.cards[0]!.originMessageId).toBe('om_user_1');
    expect(cotTerminal(cot.cards[0]!)).toBeNull();
    expect(submitCommands).toEqual(['team.submit', 'dispatcher.submit']);
    expect(JSON.stringify(bot.sentCards[0]!.card)).toContain(
      'Dreamux route ended',
    );
    expect(JSON.stringify(bot.sentCards[0]!.card)).not.toContain('dissolved');
    port.emit(
      assistantMessage('turn-fallback', 'dispatcher', 'dispatcher answered'),
    );
    await waitFor(() => cotTexts(cot.cards[0]!).length === 2);
    expectOpeningTexts(cot.cards[0]!, ['dispatcher answered']);

    // The TeamLeader whose route was refused stays anchorless and presents nothing.
    port.emit(assistantMessage('turn-fallback', 'leader', 'never displayed'));
    port.emit(nativeEnd('leader'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(cot.cards).toHaveLength(1);

    await session.close();
  });

  it('opens no ghost card when Core refuses a submission before announcing teammate.input', async () => {
    const { session, cot, port } = await harness(
      'chan-cot-rejected',
      async (): Promise<JsonValue> => {
        throw teamClosedError();
      },
    );

    const outcome = await submit(session, 'alpha', {
      kind: 'chat',
      attrs: {},
      text: 'hello',
      reminder: '',
      sourceId: 'message-rejected',
      anchor: {
        chatId: 'chat-group',
        messageId: 'message-rejected',
        target: chatTarget('chat-group', 'group'),
      },
    });

    expect(outcome.status).toBe('rejected');
    expect(cot.cards).toHaveLength(0);
    port.emit(assistantMessage('turn-later', 'leader', 'must stay anchorless'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(cot.cards).toHaveLength(0);

    await session.close();
  });

  it.each(['failed', 'stopped'] as const)(
    'opens on teammate.input and closes with error when Core ends a %s submission',
    async (failure) => {
      const { session, cot } = await harness(
        `chan-cot-${failure}`,
        async (_command, payload, emit): Promise<JsonValue> => {
          emit(inputEvent('leader', 'hello', sourceIdOf(payload)));
          emit(nativeEnd('leader', 'failed', `fixture ${failure}`));
          if (failure === 'stopped') return { status: 'stopped' };
          return {
            status: 'failed',
            error: { code: 'RUNTIME_FAILED', message: 'fixture failure' },
          };
        },
      );

      const outcome = await submit(session, 'alpha', {
        kind: 'chat',
        attrs: {},
        text: 'hello',
        reminder: '',
        sourceId: `message-${failure}`,
        anchor: {
          chatId: 'chat-group',
          messageId: `message-${failure}`,
          target: chatTarget('chat-group', 'group'),
        },
      });

      expect(outcome.status).toBe(failure);
      await waitFor(() => cot.cards.length === 1);
      await waitFor(() => cotTerminal(cot.cards[0]!) === 'error');
      expectOpeningTexts(cot.cards[0]!, [`fixture ${failure}`]);

      await session.close();
    },
  );

  it('keeps an announced ambiguous submission open with only its opening flavour', async () => {
    const { session, cot } = await harness(
      'chan-cot-ambiguous-result',
      async (_command, payload, emit) => {
        emit(inputEvent('dispatcher', 'hello', sourceIdOf(payload)));
        return {
          status: 'ambiguous',
          error: { code: 'ADMISSION_UNKNOWN', message: 'fixture ambiguity' },
        };
      },
    );

    const outcome = await submit(session, null, {
      kind: 'chat',
      attrs: {},
      text: 'hello',
      reminder: '',
      sourceId: 'message-ambiguous',
      anchor: {
        chatId: 'chat-dm',
        messageId: 'message-ambiguous',
        target: chatTarget('chat-dm', 'p2p'),
      },
    });

    expect(outcome.status).toBe('ambiguous');
    await waitFor(() => cot.cards.length === 1);
    await waitFor(() => cotTexts(cot.cards[0]!).length === 1);
    expect(cot.cards[0]!.originMessageId).toBe('message-ambiguous');
    expect(cotTerminal(cot.cards[0]!)).toBeNull();
    expectOpeningTexts(cot.cards[0]!, []);

    await session.close();
  });

  it('opens no ghost card when transport fails before Core announces teammate.input', async () => {
    const { session, cot } = await harness('chan-cot-ambiguous', async () => {
      throw new Error('unknown transport failure');
    });

    const outcome = await submit(session, null, {
      kind: 'chat',
      attrs: {},
      text: 'hello',
      reminder: '',
      sourceId: 'om_user_1',
      anchor: {
        chatId: 'oc_dm',
        messageId: 'om_user_1',
        target: chatTarget('oc_dm', 'p2p'),
      },
    });

    expect(outcome.status).toBe('error');
    expect(cot.cards).toHaveLength(0);

    await session.close();
  });
});

describe.each([
  ['context.compacted', 'COMPACTED SESSION'],
  ['turn.interrupted', '[Request interrupted by user]'],
] as const)('FeishuChannelSession COT — %s display identity', (kind, label) => {
  it.each([false, true])(
    'matches assistant.message card events with an open card: %s',
    async (open) => {
      const deliver = async (activity: RuntimeActivity) => {
        const { session, cot, port } = await harness(
          'chan-cot-marker',
          async (command, payload, emit) => {
            if (command !== 'dispatcher.submit')
              throw new Error(`unexpected ${command}`);
            emit(inputEvent('dispatcher', 'hello', sourceIdOf(payload)));
            return { status: 'submitted', turn_id: 'turn-1' };
          },
        );
        try {
          await submit(session, null, {
            kind: 'chat',
            attrs: {},
            text: 'hello',
            reminder: '',
            sourceId: 'om_user_1',
            anchor: {
              chatId: 'oc_dm',
              messageId: 'om_user_1',
              target: chatTarget('oc_dm', 'p2p'),
            },
          });
          port.emit(nativeEnd('dispatcher'));
          await waitFor(
            () =>
              cot.cards.length === 1 && cotTerminal(cot.cards[0]!) === 'done',
          );

          if (open) {
            port.emit(
              assistantMessage('before', 'dispatcher', 'Before the marker'),
            );
            await waitFor(
              () =>
                cot.cards.length === 2 && cotTexts(cot.cards[1]!).length === 1,
            );
          }
          expect(cot.cards).toHaveLength(open ? 2 : 1);
          port.emit(activityEvent('dispatcher', activity));
          await waitFor(
            () =>
              cot.cards.length === 2 && cotTexts(cot.cards[1]!).includes(label),
          );
          const card = cot.cards[1]!;
          expect(card.originMessageId).toBe('om_user_1');
          expect(card.chatId).toBe('oc_dm');
          expect(cotTerminal(card)).toBeNull();
          port.emit(tokenUsage('dispatcher', 'native-event', null));
          port.emit(
            nativeEnd(
              'dispatcher',
              kind === 'turn.interrupted' ? 'interrupted' : 'completed',
            ),
          );
          await waitFor(() => cotTerminal(card) !== null);
          expect(cot.cards).toHaveLength(2);
          expect(cotTerminal(card)).toBe(
            kind === 'turn.interrupted' ? 'interrupted' : 'done',
          );
          expect(cotTexts(card)).toEqual([
            ...(open ? ['Before the marker'] : []),
            label,
            'ctx n/a | total=28.6k in=28.6k out=69',
          ]);
          return card.events.filter((event) =>
            event.eventType.startsWith('TEXT_MESSAGE_'),
          );
        } finally {
          await session.close();
        }
      };
      const expected = await deliver({
        kind: 'assistant.message',
        occurredAt: 1,
        id: 'native-event',
        text: label,
      });
      const actual = await deliver({ kind, occurredAt: 1, id: 'native-event' });
      const withoutMessageId = (events: typeof actual) =>
        events.map((event) => {
          const { messageId: _messageId, ...content } = event.content as Record<
            string,
            unknown
          >;
          return { ...event, content };
        });
      expect(withoutMessageId(actual)).toEqual(withoutMessageId(expected));
      const messageIds = actual
        .filter((event) => event.eventType === 'TEXT_MESSAGE_START')
        .map((event) => (event.content as { messageId: string }).messageId);
      expect(new Set(messageIds).size).toBe(open ? 3 : 2);
      const markerIndex = open ? 3 : 0;
      expect(actual[markerIndex]!.content).not.toEqual(
        expected[markerIndex]!.content,
      );
    },
  );
});

describe('FeishuChannelSession COT — token.usage reaches the open card', () => {
  it('appends the rendered usage line for a percentage context', async () => {
    const { session, cot, port } = await harness(
      'chan-cot-usage',
      async (command, payload, emit) => {
        if (command !== 'dispatcher.submit')
          throw new Error(`unexpected ${command}`);
        emit(inputEvent('dispatcher', 'hello', sourceIdOf(payload)));
        return { status: 'submitted', turn_id: 'turn-1' };
      },
    );

    await submit(session, null, {
      kind: 'chat',
      attrs: {},
      text: 'hello',
      reminder: '',
      sourceId: 'om_user_1',
      anchor: {
        chatId: 'oc_dm',
        messageId: 'om_user_1',
        target: chatTarget('oc_dm', 'p2p'),
      },
    });
    await waitFor(() => cotTexts(cot.cards[0]!).length === 1);

    port.emit(
      tokenUsage('dispatcher', 'turn-1', {
        usedTokens: 14_500,
        windowTokens: 29_000,
      }),
    );
    await waitFor(() => cotTexts(cot.cards[0]!).length === 2);
    expect(cotTexts(cot.cards[0]!)).toContain(
      'ctx 50% | total=28.6k in=28.6k out=69',
    );

    port.emit(nativeEnd('dispatcher'));
    await waitFor(() => cotTerminal(cot.cards[0]!) !== null);
    expect(cot.cards).toHaveLength(1);
    await session.close();
  });

  it('renders n/a when the activity carries no context', async () => {
    const { session, cot, port } = await harness(
      'chan-cot-usage-na',
      async (command, payload, emit) => {
        if (command !== 'dispatcher.submit')
          throw new Error(`unexpected ${command}`);
        emit(inputEvent('dispatcher', 'hello', sourceIdOf(payload)));
        return { status: 'submitted', turn_id: 'turn-1' };
      },
    );

    await submit(session, null, {
      kind: 'chat',
      attrs: {},
      text: 'hello',
      reminder: '',
      sourceId: 'om_user_2',
      anchor: {
        chatId: 'oc_dm',
        messageId: 'om_user_2',
        target: chatTarget('oc_dm', 'p2p'),
      },
    });
    await waitFor(() => cotTexts(cot.cards[0]!).length === 1);

    port.emit(tokenUsage('dispatcher', 'native-event', null));
    await waitFor(() => cotTexts(cot.cards[0]!).length === 2);
    expect(cotTexts(cot.cards[0]!)).toContain(
      'ctx n/a | total=28.6k in=28.6k out=69',
    );

    await session.close();
  });
});

describe('FeishuChannelSession COT — a Reply never touches the anchor', () => {
  it('leaves the open card and its anchor exactly as they were', async () => {
    const { session, cot, port, bot } = await harness(
      'chan-cot-reply',
      async (command, payload, emit) => {
        if (command !== 'team.submit') throw new Error(`unexpected ${command}`);
        emit(inputEvent('leader', 'hello', sourceIdOf(payload)));
        return { status: 'submitted', turn_id: 'turn-1' };
      },
    );

    await submit(session, 'alpha', {
      kind: 'chat',
      attrs: {},
      text: 'hello',
      reminder: '',
      sourceId: 'om_user_1',
      anchor: {
        chatId: 'oc_group',
        messageId: 'om_user_1',
        target: chatTarget('oc_group', 'group'),
      },
    });
    await waitFor(() => cot.cards.length === 1);

    // The TeamLeader replies into the chat mid-turn. Its receipt is a message
    // id this session now owns as an address — and nothing else.
    const reply = await replyDef.handle(
      {
        session: session.tools,
        caller: {
          kind: 'team_leader',
          team_name: 'alpha',
          leader_name: 'alpha-leader',
        },
      },
      { chatId: 'oc_group', text: 'a visible reply' },
    );
    expect(reply['message_ids']).toHaveLength(1);
    expect(bot.sentMessages).toHaveLength(1);

    port.emit(assistantMessage('turn-1', 'leader', 'still the same card'));
    await waitFor(() => cotTexts(cot.cards[0]!).length === 2);

    // No new card, no re-anchor, and the one card is still open on the
    // operator's original message.
    expect(cot.cards).toHaveLength(1);
    expect(cot.cards[0]!.originMessageId).toBe('om_user_1');
    expect(cotTerminal(cot.cards[0]!)).toBeNull();

    port.emit(nativeEnd('leader'));
    await waitFor(() => cotTerminal(cot.cards[0]!) !== null);
    expect(cot.cards).toHaveLength(1);

    await session.close();
  });

  it('does not give an anchorless Dispatcher one', async () => {
    const { session, cot, port } = await harness(
      'chan-cot-reply-anchorless',
      async () => {
        throw new Error('no submit expected in this test');
      },
    );

    await replyDef.handle(
      { session: session.tools, caller: { kind: 'dispatcher' } },
      { chatId: 'oc_dm', text: 'an unprompted reply' },
    );

    port.emit(assistantMessage('turn-x', 'dispatcher', 'after the reply'));
    port.emit(nativeEnd('dispatcher'));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(cot.cards).toHaveLength(0);
    await session.close();
  });
});

describe('FeishuChannelSession COT — a bot without a COT surface', () => {
  it('presents nothing and breaks nothing', async () => {
    const bot = createFakeFeishuBot();
    const session = newSession(bot, 'chan-cot-absent');
    const port = fakePort(async (_command, payload, emit) => {
      emit(inputEvent('dispatcher', 'hello', sourceIdOf(payload)));
      return { status: 'submitted', turn_id: 'turn-1' };
    });
    await session.initialize(port.port);

    const outcome = await submit(session, null, {
      kind: 'chat',
      attrs: {},
      text: 'hello',
      reminder: '',
      sourceId: 'om_user_1',
      anchor: {
        chatId: 'oc_dm',
        messageId: 'om_user_1',
        target: chatTarget('oc_dm', 'p2p'),
      },
    });
    port.emit(assistantMessage('turn-1', 'dispatcher', 'the answer'));
    port.emit(nativeEnd('dispatcher'));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(outcome).toEqual({ status: 'submitted', turnId: 'turn-1' });
    await session.close();
  });
});

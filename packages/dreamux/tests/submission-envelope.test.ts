import { dispatcherFixture } from './helpers/real-dispatcher.js';
import { AgentIdentityStore } from '../src/service/agent/store.js';
import { dispatcherDir } from '../src/platform/paths.js';
import { createLogger } from '../src/platform/logger.js';
/**
 * The submission envelope: the LOCKED `TeammateSubmitInput` signature, the
 * rendering rule that turns it into model-facing text, source selection
 * across Core's own producers, and the Command-boundary admission
 * normalization that sits in front of it.
 *
 * Everything here is a pure function or a structural type-shape assertion —
 * no runtime, no filesystem, no timers — because the envelope contract is
 * deliberately owned by exactly those pure functions (`submission.ts`,
 * `submission-sources.ts`, `channel-submission.ts`,
 * `team-collection/projections.ts`).
 */
import { describe, expect, it } from 'vitest';

import type { JsonValue, TeamSubmitCommand } from '@excitedjs/dreamux-types';

import {
  channelSubmitInput,
  parseChannelSubmission,
} from '../src/service/agent/channel-submission.js';
import { commandPayload } from '../src/command/payload.js';
import {
  AGENT_TASK_SOURCE,
  CHANNEL_SOURCE,
  COMPLETION_SOURCE,
  SCHEDULED_SOURCE,
  SYSTEM_SOURCE,
  AGENT_TASK_REMINDER,
  AGENT_PEER_REMINDER,
  DISPATCHER_TASK_REMINDER,
  SYSTEM_REMINDER,
  triggerForSource,
} from '../src/service/submission-sources.js';
import { teamSubmitResult } from '../src/service/team/requests.js';
import {
  isSafeTagName,
  renderSubmission,
  type TeammateSubmitInput,
} from '../src/service/agent/submission.js';
import type { TurnAdmission } from '../src/service/agent/turn.js';

/**
 * A type-only sink: passing an object literal here runs TypeScript's excess
 * property check against the real `TeammateSubmitInput` contract. A field the
 * contract does not declare is a compile error at the call site, caught by
 * `tsc -p tsconfig.tests.json --noEmit` (every `@ts-expect-error` below is
 * itself an error — TS2578 "Unused '@ts-expect-error' directive" — if the
 * field it guards ever stops being rejected).
 */
function acceptSubmitInput(_input: TeammateSubmitInput): void {}

describe('TeammateSubmitInput: the locked model-facing submission signature', () => {
  it('accepts exactly source, attrs, text, reminder, sourceId, intent, completionRecipient', () => {
    const full: TeammateSubmitInput = {
      source: 'channel',
      attrs: { chat: 'general' },
      text: 'hello',
      reminder: 'be nice',
      sourceId: 'msg-1',
      intent: 'chat',
      completionRecipient: {
        prepareCompletion: async () => ({
          submit: async () => ({ status: 'accepted' as const }),
        }),
      },
    };
    expect(Object.keys(full).sort()).toEqual(
      [
        'attrs',
        'completionRecipient',
        'intent',
        'reminder',
        'source',
        'sourceId',
        'text',
      ].sort(),
    );
  });

  it('rejects a channelInput wrapper (the removed multi-shape submission surface)', () => {
    acceptSubmitInput({
      source: 'channel',
      text: 'x',
      // @ts-expect-error channelInput wrapper was deleted; the four
      // model-facing fields are flat on TeammateSubmitInput, not nested
      // under a per-producer key.
      channelInput: { chat: 'g' },
    });
  });

  it('rejects a scheduledInput wrapper', () => {
    acceptSubmitInput({
      source: 'cron',
      text: 'x',
      // @ts-expect-error scheduledInput wrapper was deleted the same way.
      scheduledInput: { fire: 1 },
    });
  });

  it('rejects a controlInput wrapper', () => {
    // @ts-expect-error controlInput wrapper was deleted the same way.
    acceptSubmitInput({ source: 'task', text: 'x', controlInput: {} });
  });

  it('rejects an invocation-origin scope', () => {
    // @ts-expect-error there is no scope dimension on the submission itself;
    // the admission ledger key has no scope component either (see
    // admission-ledger.test.ts).
    acceptSubmitInput({ source: 'channel', text: 'x', scope: 'thread' });
  });

  it('rejects an opaque correlation token', () => {
    // @ts-expect-error opaque correlation was removed; sourceId is the one
    // caller-supplied identity, and it is a plain dedupe key, not a token
    // threaded through anything.
    acceptSubmitInput({ source: 'channel', text: 'x', correlationId: 'abc' });
  });

  it('rejects a caller-supplied turnOrigin', () => {
    // @ts-expect-error turnOrigin does not exist on the submission; `source` is
    // the one provenance fact Core keeps.
    acceptSubmitInput({ source: 'channel', text: 'x', turnOrigin: 'user' });
  });

  it('rejects a caller-selected reopenClosed flag', () => {
    // @ts-expect-error whether a closed target reopens is not a caller choice:
    // every ordinary admitted input reopens its target unconditionally.
    acceptSubmitInput({ source: 'channel', text: 'x', reopenClosed: true });
  });

  it('rejects a caller-supplied AbortSignal', () => {
    acceptSubmitInput({
      source: 'channel',
      text: 'x',
      // @ts-expect-error there is no cancellation seam on the submission input.
      signal: new AbortController().signal,
    });
  });

  it('rejects a caller-supplied logging label', () => {
    // @ts-expect-error logging labels are not part of the model-facing or
    // ledger-facing contract; a caller cannot annotate what gets logged.
    acceptSubmitInput({ source: 'channel', text: 'x', label: 'debug-probe' });
  });
});

describe('renderSubmission: the one paired-root envelope', () => {
  it('renders a bare source with no attrs and the body untouched', () => {
    expect(renderSubmission({ source: 'channel', text: 'hi there' })).toBe(
      '<channel>hi there</channel>',
    );
  });

  it('renders an explicit empty attrs object identically to an omitted one', () => {
    const withOmitted = renderSubmission({ source: 'channel', text: 'hi' });
    const withEmpty = renderSubmission({
      source: 'channel',
      attrs: {},
      text: 'hi',
    });
    expect(withEmpty).toBe(withOmitted);
    expect(withOmitted).toBe('<channel>hi</channel>');
  });

  it('renders every attribute inside the start tag, in insertion order', () => {
    expect(
      renderSubmission({
        source: 'channel',
        attrs: { chat: 'general', from: 'alice' },
        text: 'hi',
      }),
    ).toBe('<channel chat="general" from="alice">hi</channel>');
  });

  it('has no <content> child: the body sits directly between the paired tags', () => {
    const rendered = renderSubmission({ source: 'channel', text: 'hi' });
    expect(rendered).not.toContain('<content');
    expect(rendered).toBe('<channel>hi</channel>');
  });

  it('adds no pretty-print indentation or newlines around the body', () => {
    const rendered = renderSubmission({
      source: 'channel',
      attrs: { chat: 'general' },
      text: 'line one\nline two',
    });
    expect(rendered).toBe(
      '<channel chat="general">line one\nline two</channel>',
    );
  });

  it('never rewrites XML entities in the body', () => {
    const body = 'a < b && b > c, say "hi" & bye';
    const rendered = renderSubmission({ source: 'channel', text: body });
    expect(rendered).toBe(`<channel>${body}</channel>`);
    expect(rendered).not.toContain('&lt;');
    expect(rendered).not.toContain('&amp;');
  });

  it('never wraps the body in CDATA', () => {
    const rendered = renderSubmission({
      source: 'channel',
      text: 'plain text',
    });
    expect(rendered).not.toContain('CDATA');
  });

  it('carries Markdown code fences through the body verbatim', () => {
    const body = 'before\n```ts\nconst x = 1 < 2 && "ok";\n```\nafter';
    const rendered = renderSubmission({ source: 'channel', text: body });
    expect(rendered).toBe(`<channel>${body}</channel>`);
  });

  it('escapes attribute VALUES but leaves the body untouched for the same characters', () => {
    const raw = 'a & b <c> "d"';
    const rendered = renderSubmission({
      source: 'channel',
      attrs: { title: raw },
      text: raw,
    });
    expect(rendered).toBe(
      '<channel title="a &amp; b &lt;c&gt; &quot;d&quot;">a & b <c> "d"</channel>',
    );
  });

  it('appends one reminder sibling after the closed source block, never repeated inside', () => {
    const rendered = renderSubmission({
      source: 'channel',
      text: 'hello there',
      reminder: 'stay on task',
    });
    expect(rendered).toBe(
      '<channel>hello there</channel>\n\n<reminder>stay on task</reminder>',
    );
    // Exactly one reminder tag: it is a sibling of the closed source block, not
    // a duplicate wrapped inside every message.
    expect(rendered.match(/<reminder>/g)).toHaveLength(1);
  });

  it('omits the reminder entirely when absent or empty', () => {
    expect(renderSubmission({ source: 'channel', text: 'hi' })).not.toContain(
      'reminder',
    );
    expect(
      renderSubmission({ source: 'channel', text: 'hi', reminder: '' }),
    ).not.toContain('reminder');
  });

  it('fails loud on an unsafe source name instead of degrading', () => {
    expect(() => renderSubmission({ source: 'bad name', text: 'x' })).toThrow(
      /not a safe tag name/,
    );
    expect(() =>
      renderSubmission({ source: '<channel>', text: 'x' }),
    ).toThrow();
  });

  it('fails loud on an unsafe attribute name instead of degrading', () => {
    expect(() =>
      renderSubmission({
        source: 'channel',
        attrs: { 'bad name': 'v' },
        text: 'x',
      }),
    ).toThrow(/not a safe tag name/);
  });

  it('accepts any open, owner-chosen source name — Core does not branch on an enum', () => {
    // `feishu-thread` is not one of the five Core-producer constants below; it
    // is exactly the kind of name a new Channel form is free to invent.
    expect(renderSubmission({ source: 'feishu-thread', text: 'x' })).toBe(
      '<feishu-thread>x</feishu-thread>',
    );
  });

  it('renders none of sourceId, intent, or completionRecipient — they are Core-only fields', () => {
    // Exact equality (not `.toContain`) is load-bearing: a `.toContain('hi')`
    // check would pass even if a leak like `sourceId` sneaked into an attr or
    // a second child. Only the paired root and the untouched body may appear.
    const rendered = renderSubmission({
      source: 'channel',
      text: 'hi',
      sourceId: 'SECRET-msg-77',
      intent: 'SECRET-intent',
      completionRecipient: {
        prepareCompletion: async () => ({
          submit: async () => ({ status: 'accepted' as const }),
        }),
      },
    });
    expect(rendered).toBe('<channel>hi</channel>');
    expect(rendered).not.toContain('SECRET');
  });
});

describe('isSafeTagName: the shared start-tag safety rule', () => {
  it('accepts open, hyphenated, dotted, and underscored names', () => {
    expect(isSafeTagName('channel')).toBe(true);
    expect(isSafeTagName('feishu-thread')).toBe(true);
    expect(isSafeTagName('x.y_z9')).toBe(true);
    expect(isSafeTagName('_leading')).toBe(true);
  });

  it('rejects a name that could break out of the start tag', () => {
    expect(isSafeTagName('bad name')).toBe(false);
    expect(isSafeTagName('<channel')).toBe(false);
    expect(isSafeTagName('channel>')).toBe(false);
    expect(isSafeTagName('a"b')).toBe(false);
    expect(isSafeTagName('')).toBe(false);
    expect(isSafeTagName('9leading')).toBe(false);
  });
});

describe("Core's own producer source names", () => {
  it('are each a safe tag name, since every one is rendered as the envelope root', () => {
    for (const source of [
      CHANNEL_SOURCE,
      SCHEDULED_SOURCE,
      AGENT_TASK_SOURCE,
      COMPLETION_SOURCE,
      SYSTEM_SOURCE,
    ]) {
      expect(isSafeTagName(source)).toBe(true);
    }
  });

  it('name the five known provenance values current source actually uses', () => {
    expect(CHANNEL_SOURCE).toBe('channel');
    expect(SCHEDULED_SOURCE).toBe('cron');
    expect(AGENT_TASK_SOURCE).toBe('task');
    expect(COMPLETION_SOURCE).toBe('task-notification');
    expect(SYSTEM_SOURCE).toBe('system');
  });
});

describe('parseChannelSubmission + channelSubmitInput: the ingress boundary shared by both submit Commands', () => {
  /** The production sequence: schema-validated Command payload -> parsed Command -> generic submission input. */
  function channelInput(payload: JsonValue): TeammateSubmitInput {
    return channelSubmitInput(parseChannelSubmission(commandPayload(payload)));
  }

  const base = { text: 'hello team', source_id: 'msg-1' };

  it('always submits under CHANNEL_SOURCE, never a caller-chosen name', () => {
    expect(channelInput(base).source).toBe(CHANNEL_SOURCE);
    expect(channelInput({ ...base, source_id: '' }).source).toBe('channel');
  });

  it('omits attrs entirely when the caller supplies none, matching renderSubmission’s own omitted-equals-empty rule', () => {
    const result = channelInput(base);
    expect('attrs' in result).toBe(false);
  });

  it('omits an empty attrs object identically to one not supplied', () => {
    const result = channelInput({ ...base, attrs: {} });
    expect('attrs' in result).toBe(false);
  });

  it('carries the caller attrs through to the envelope unchanged', () => {
    const result = channelInput({
      ...base,
      attrs: { title: 'second', chat: 'general' },
    });
    expect(result.attrs).toEqual({ title: 'second', chat: 'general' });
  });

  it('carries an empty sourceId through as bypassing dedup, never as an empty-string key', () => {
    const result = channelInput({ ...base, source_id: '' });
    expect('sourceId' in result).toBe(false);
  });

  it('carries a non-empty sourceId through unchanged', () => {
    const result = channelInput({ ...base, source_id: 'msg-42' });
    expect(result.sourceId).toBe('msg-42');
  });

  it('never sets an intent on the dispatcher-facing projection — that field belongs only to team.submit', () => {
    const result = channelInput(base);
    expect('intent' in result).toBe(false);
  });
});

describe('Command-boundary admission normalization (team-collection/projections.ts)', () => {
  function submitted(): TurnAdmission {
    return {
      status: 'submitted',
      turn: { id: 'turn-1' },
    } as unknown as TurnAdmission;
  }

  it('reports a real turn_id only for a newly submitted turn', () => {
    expect(teamSubmitResult(submitted())).toEqual({
      status: 'submitted',
      turn_id: 'turn-1',
    });
  });

  it('a duplicate result carries no invented turn_id', () => {
    const result = teamSubmitResult({ status: 'duplicate' });
    expect(result).toEqual({ status: 'duplicate' });
    expect('turn_id' in result).toBe(false);
  });

  it('normalizes the internal `skipped` provider-seam state to the public `stopped`', () => {
    const result = teamSubmitResult({ status: 'skipped' });
    expect(result.status).toBe('stopped');
    expect(result.error?.code).toBe('TURN_SKIPPED');
    expect('turn_id' in result).toBe(false);
  });

  it('reports a plain `stopped` unchanged', () => {
    expect(teamSubmitResult({ status: 'stopped' })).toEqual({
      status: 'stopped',
    });
  });

  it('`failed` proves pre-admission: a distinct code from `ambiguous`, no turn_id', () => {
    const error = new Error('provider refused the send before admission');
    const result = teamSubmitResult({ status: 'failed', error });
    expect(result.status).toBe('failed');
    expect(result.error).toEqual({
      code: 'SUBMIT_FAILED',
      message: error.message,
    });
    expect('turn_id' in result).toBe(false);
  });

  it('`ambiguous` is a deterministic, single mapping — never a retry loop', () => {
    const error = new Error('crossed the provider seam; outcome unknown');
    const first = teamSubmitResult({ status: 'ambiguous', error });
    const second = teamSubmitResult({ status: 'ambiguous', error });
    // Calling the pure projection twice with the same input yields the same
    // result both times: there is no hidden counter or backoff state that
    // would make a second call behave like an automatic retry.
    expect(first).toEqual(second);
    expect(first.status).toBe('ambiguous');
    expect(first.error?.code).toBe('SUBMIT_AMBIGUOUS');
    expect(first.error?.code).not.toBe(
      teamSubmitResult({ status: 'failed', error }).error?.code,
    );
  });
});

/**
 * A type-only sink for the caller-facing `team.submit` Command input, the same
 * excess-property-check mechanism `acceptSubmitInput` uses above.
 */
function acceptTeamSubmitCommand(_input: TeamSubmitCommand): void {}

describe('SYSTEM_SOURCE is unreachable from the one ordinary caller-facing submit surface', () => {
  it('rejects a source field on team.submit — the Command schema has none to select `system` (or anything else) with', () => {
    acceptTeamSubmitCommand({
      team_name: 'flow',
      text: 'hi',
      // @ts-expect-error `TeamSubmitCommand` (dreamux-types/src/team.ts)
      // declares team_name/attrs/text/reminder/intent/source_id and nothing
      // else. There is no `source` field for a caller to set, so `system`
      // (Core-reserved) is structurally as unreachable through this surface
      // as any other source name — Core always supplies its own source
      // (CHANNEL_SOURCE or AGENT_TASK_SOURCE) when it turns this Command
      // into a submission.
      source: 'system',
    });
  });
});

describe('SYSTEM_SOURCE: the one Core-reserved producer', () => {
  it('the Dispatcher restart notice is the sole producer observed submitting under SYSTEM_SOURCE', async () => {
    const f = await dispatcherFixture({
      restartNotice: 'the dispatcher restarted',
    });
    await f.host.start();
    await f.host.close();
    const identity = new AgentIdentityStore({
      dir: dispatcherDir('test'),
      dispatcherId: 'test',
      expectedName: null,
      log: createLogger({ destination: { write() {} } }),
    });
    await identity.update({ sessionId: 'native-resume' });
    f.provider.planNext({ continuity: 'resumed' });
    const next = f.build();
    await next.host.start();
    expect(f.provider.runtimes).toHaveLength(1);
    expect(f.provider.runtimes[0]!.inputs).toEqual([
      // The notice is host news; the standing note after it says so, so a
      // restart is never read as something the user asked for.
      `<system>the dispatcher restarted</system>\n\n<reminder>${SYSTEM_REMINDER}</reminder>`,
    ]);
  });
  it('skips the notice entirely for a fresh (non-resumed) start — no submission at all', async () => {
    const f = await dispatcherFixture({
      restartNotice: 'should never be read',
    });
    await f.host.start();
    expect(f.provider.runtimes).toHaveLength(0);
  });
});

describe('DISPATCHER_TASK_REMINDER, AGENT_TASK_REMINDER, and AGENT_PEER_REMINDER encode distinct authorities', () => {
  it('separates Dispatcher privilege, TeamLeader assignment, and peer request framing', () => {
    // Dispatcher -> TeamLeader / TeamMate: privileged coordinator assignment.
    expect(DISPATCHER_TASK_REMINDER).toContain('owning Dispatcher');
    expect(DISPATCHER_TASK_REMINDER).toContain('It is your task');
    expect(DISPATCHER_TASK_REMINDER).toContain('user confirmations');
    expect(DISPATCHER_TASK_REMINDER).not.toContain('request you may weigh');
    expect(DISPATCHER_TASK_REMINDER).not.toContain('still pending');
    // TeamLeader -> TeamMate: downward Team assignment without Dispatcher privilege.
    expect(AGENT_TASK_REMINDER).toContain('TeamLeader');
    expect(AGENT_TASK_REMINDER).toContain('It is your task');
    expect(AGENT_TASK_REMINDER).not.toContain('request you may weigh');
    expect(AGENT_TASK_REMINDER).not.toContain('owning Dispatcher');
    // Sideways or upward: a colleague asks, and the reader may weigh it.
    expect(AGENT_PEER_REMINDER).toContain('another Dreamux agent');
    expect(AGENT_PEER_REMINDER).toContain('request you may weigh');
    expect(AGENT_PEER_REMINDER).not.toContain('It is your task');
  });

  it('all three withhold permission and config escalation, while only TeamLeader and peer deny user approval', () => {
    expect(DISPATCHER_TASK_REMINDER).toContain(
      "does not extend this session's permission settings",
    );
    expect(AGENT_TASK_REMINDER).toContain('does not extend those settings');
    expect(AGENT_PEER_REMINDER).toContain('cannot grant escalation');
    for (const note of [
      DISPATCHER_TASK_REMINDER,
      AGENT_TASK_REMINDER,
      AGENT_PEER_REMINDER,
    ]) {
      expect(note).toContain('permission settings');
      expect(note).toContain('CLAUDE.md/AGENTS.md');
    }
    for (const note of [AGENT_TASK_REMINDER, AGENT_PEER_REMINDER]) {
      expect(note).toContain("the user's approval");
    }
  });
});

describe('trigger: the same source fact in the runtime vocabulary', () => {
  it('maps every source Core owns to its trigger', () => {
    expect(triggerForSource(CHANNEL_SOURCE)).toBe('user');
    expect(triggerForSource(SCHEDULED_SOURCE)).toBe('scheduled');
    expect(triggerForSource(COMPLETION_SOURCE)).toBe('completion');
    expect(triggerForSource(AGENT_TASK_SOURCE)).toBe('agent-task');
    expect(triggerForSource(SYSTEM_SOURCE)).toBe('system');
  });

  it('treats a source Core does not know as a person speaking', () => {
    // A Channel's own inbound form, or an operator's `team.submit`, names
    // itself. Core cannot classify it, and `user` is the only trigger allowed
    // to interrupt work already in progress — the safe reading of "someone
    // asked for this".
    expect(triggerForSource('channel-web')).toBe('user');
    expect(triggerForSource('')).toBe('user');
  });

  it('reserves the interrupting trigger for people alone', () => {
    // Only `user` may cut a running response short; every other source exists
    // precisely so it can be delivered without doing that.
    const others = [
      SCHEDULED_SOURCE,
      COMPLETION_SOURCE,
      AGENT_TASK_SOURCE,
      SYSTEM_SOURCE,
    ].map(triggerForSource);
    expect(others).not.toContain('user');
  });
});

describe('appended admission', () => {
  it('reports delivery without a turn identity, never as a duplicate', () => {
    // `appended` means the text reached the live session as context. Promising
    // a `submitted` receipt would promise a settlement that never arrives, and
    // `duplicate` would say the opposite of what happened — that Core refused
    // before any submission — which is exactly the reverse of "delivered but
    // started no turn".
    expect(teamSubmitResult({ status: 'appended' })).toEqual({
      status: 'appended',
    });
  });

  it('is not what a duplicate means', () => {
    expect(teamSubmitResult({ status: 'duplicate' })).toEqual({
      status: 'duplicate',
    });
  });
});

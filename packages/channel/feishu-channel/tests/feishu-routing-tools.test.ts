/**
 * Authorization for `bind_channel`/`unbind_channel`/`list_bindings` is two
 * disjoint tool definitions per name, not one definition branching on caller
 * (COVERAGE CELL F, TeamLeader failure ledger item 21: a capability move must
 * not silently drop TeamLeader self-bind/self-release).
 *
 * The Dispatcher definitions accept an arbitrary `team_name` and reach every
 * route. The TeamLeader definitions have no `team_name` field in their input
 * schema at all — `leaseTeamName` derives the Team from the caller the MCP
 * lease already bound, and passes it as `requireOwner`, so the TeamLeader
 * handler can only ever act on routes that are free or already its own.
 */
import { describe, expect, it, vi } from 'vitest';
import { makeToolSession } from './helpers/feishu-tool-session.js';
import { FeishuSessionExtensions } from '../src/feishu-extensions.js';
import { createFeishuLifecycle } from '../src/session/lifecycle.js';

import type { ChannelMcpCaller } from '@excitedjs/dreamux-types';

import { createFeishuSessionMcp } from '../src/tools/session-mcp.js';

import {
  bindChannelDef,
  leaderBindChannelDef,
  leaderUnbindChannelDef,
  listBindingsDef,
  unbindChannelDef,
} from '../src/tools/routing-tools.js';
import type { FeishuBindingView } from '../src/routing/index.js';
import type { FeishuTarget } from '../src/routing/target.js';
import type {
  FeishuToolContext,
  FeishuToolSession,
} from '../src/tools/types.js';

const teamLeader: ChannelMcpCaller = {
  kind: 'team_leader',
  team_name: 'my-team',
  leader_name: 'leader-1',
};
const dispatcher: ChannelMcpCaller = { kind: 'dispatcher' };

interface RecordedBind {
  target: FeishuTarget;
  teamName: string;
  display: string | null;
  requireOwner?: string | undefined;
}
interface RecordedUnbind {
  target: FeishuTarget;
  requireOwner?: string | undefined;
}

function fakeSession(): FeishuToolSession & {
  readonly binds: RecordedBind[];
  readonly unbinds: RecordedUnbind[];
} {
  const binds: RecordedBind[] = [];
  const unbinds: RecordedUnbind[] = [];
  const tools = makeToolSession({
    bindChannel: async (input) => {
      binds.push(input);
      return { team_name: input.teamName, previous_team_name: null };
    },
    unbindChannel: async (target, requireOwner) => {
      unbinds.push({ target, requireOwner });
      return { team_name: 'released-team' };
    },
  });
  return Object.assign(tools, { binds, unbinds });
}

function ctx(
  caller: ChannelMcpCaller,
  session: FeishuToolSession,
): FeishuToolContext {
  return { caller, session };
}

describe('bind_channel — Dispatcher vs TeamLeader are disjoint definitions', () => {
  it.each([null, '', 'omt_topic'])(
    'converts the wire thread id %s directly into the same bind and unbind target',
    async (threadId) => {
      const session = fakeSession();
      const raw = {
        chat_id: 'oc_target',
        thread_id: threadId,
        team_name: 'team-a',
      };
      await bindChannelDef.handle(
        ctx(dispatcher, session),
        bindChannelDef.parse(raw),
      );
      await unbindChannelDef.handle(
        ctx(dispatcher, session),
        unbindChannelDef.parse(raw),
      );
      const target =
        threadId === null || threadId === ''
          ? { kind: 'group', chatId: 'oc_target' }
          : { kind: 'topic', chatId: 'oc_target', threadId };
      expect(session.binds[0]!.target).toEqual(target);
      expect(session.unbinds[0]!.target).toEqual(target);
    },
  );

  it('the TeamLeader input schema has no team_name property at all', () => {
    const props = (
      leaderBindChannelDef.inputSchema as {
        properties: Record<string, unknown>;
      }
    ).properties;
    expect(Object.hasOwn(props, 'team_name')).toBe(false);
    // The Dispatcher schema does require one.
    const dispatcherProps = bindChannelDef.inputSchema as {
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(dispatcherProps.required).toContain('team_name');
  });

  it('the TeamLeader definition derives the Team from the caller without requireOwner for whole-group binds, but preserves requireOwner for topic binds and forbids other-Team topics when setting groupAccess', async () => {
    const session = fakeSession();
    const wholeGroup = leaderBindChannelDef.parse({ chat_id: 'oc_own' });
    await leaderBindChannelDef.handle(ctx(teamLeader, session), wholeGroup);

    const topicBind = leaderBindChannelDef.parse({
      chat_id: 'oc_own',
      thread_id: 'omt_1',
    });
    await leaderBindChannelDef.handle(ctx(teamLeader, session), topicBind);

    const groupWithAccess = leaderBindChannelDef.parse({
      chat_id: 'oc_access',
      trust_group: true,
    });
    await leaderBindChannelDef.handle(
      ctx(teamLeader, session),
      groupWithAccess,
    );

    expect(session.binds).toEqual([
      {
        target: { kind: 'group', chatId: 'oc_own' },
        teamName: 'my-team',
        display: null,
      },
      {
        target: { kind: 'topic', chatId: 'oc_own', threadId: 'omt_1' },
        teamName: 'my-team',
        display: null,
        requireOwner: 'my-team',
      },
      {
        target: { kind: 'group', chatId: 'oc_access' },
        teamName: 'my-team',
        display: null,
        forbidOtherTeamTopicsInChat: true,
        groupAccess: { trustGroup: true },
      },
    ]);
  });

  it('the Dispatcher definition passes whatever team_name the caller supplied, with no requireOwner', async () => {
    const session = fakeSession();
    const input = bindChannelDef.parse({
      chat_id: 'oc_any',
      team_name: 'arbitrary-team',
    });
    await bindChannelDef.handle(ctx(dispatcher, session), input);

    expect(session.binds).toEqual([
      {
        target: { kind: 'group', chatId: 'oc_any' },
        teamName: 'arbitrary-team',
        display: null,
      },
    ]);
  });

  it('only the Dispatcher catalog advertises bind_channel/unbind_channel/list_bindings', () => {
    expect(bindChannelDef.callers).toEqual(['dispatcher']);
    expect(unbindChannelDef.callers).toEqual(['dispatcher']);
    expect(listBindingsDef.callers).toEqual(['dispatcher']);
    expect(leaderBindChannelDef.callers).toEqual(['team_leader']);
    expect(leaderUnbindChannelDef.callers).toEqual(['team_leader']);
  });
});

describe('unbind_channel — TeamLeader self-release', () => {
  it('the TeamLeader input schema has no team_name property', () => {
    const props = (
      leaderUnbindChannelDef.inputSchema as {
        properties: Record<string, unknown>;
      }
    ).properties;
    expect(Object.hasOwn(props, 'team_name')).toBe(false);
  });

  it("the TeamLeader definition releases only its own Team's routes", async () => {
    const session = fakeSession();
    const input = leaderUnbindChannelDef.parse({ chat_id: 'oc_mine' });
    await leaderUnbindChannelDef.handle(ctx(teamLeader, session), input);

    expect(session.unbinds).toEqual([
      { target: { kind: 'group', chatId: 'oc_mine' }, requireOwner: 'my-team' },
    ]);
  });

  it('the Dispatcher definition releases without a requireOwner restriction', async () => {
    const session = fakeSession();
    const input = unbindChannelDef.parse({ chat_id: 'oc_anyones' });
    await unbindChannelDef.handle(ctx(dispatcher, session), input);

    expect(session.unbinds).toEqual([
      {
        target: { kind: 'group', chatId: 'oc_anyones' },
        requireOwner: undefined,
      },
    ]);
  });
});

describe('list_bindings — query parameters narrow one table read', () => {
  function row(
    input: Pick<
      FeishuBindingView,
      'target_kind' | 'chat_id' | 'thread_id' | 'team_name'
    >,
  ): FeishuBindingView {
    return {
      ...input,
      display: null,
      space_name: null,
      created_at: 1,
      updated_at: 1,
    };
  }

  const rows: readonly FeishuBindingView[] = [
    row({
      target_kind: 'group',
      chat_id: 'oc_space',
      thread_id: null,
      team_name: 'alpha',
    }),
    row({
      target_kind: 'topic',
      chat_id: 'oc_space',
      thread_id: 'omt_one',
      team_name: 'beta',
    }),
    row({
      target_kind: 'topic',
      chat_id: 'oc_space',
      thread_id: 'omt_two',
      team_name: 'alpha',
    }),
    row({
      target_kind: 'group',
      chat_id: 'oc_other',
      thread_id: null,
      team_name: 'beta',
    }),
  ];

  /** Each matched row as `chat_id#thread_id`, in table order. */
  async function matched(args: unknown): Promise<string[]> {
    const session = fakeSession();
    vi.spyOn(session.routing, 'listBindings').mockReturnValue(rows);
    const result = await listBindingsDef.handle(
      ctx(dispatcher, session),
      listBindingsDef.parse(args),
    );
    const bindings = result['bindings'] as unknown as FeishuBindingView[];
    return bindings.map((item) => `${item.chat_id}#${item.thread_id ?? ''}`);
  }

  it('returns the whole table when no filter is supplied', async () => {
    expect(await matched({})).toEqual([
      'oc_space#',
      'oc_space#omt_one',
      'oc_space#omt_two',
      'oc_other#',
    ]);
    // The tool is still reachable with no arguments at all.
    expect(await matched(undefined)).toHaveLength(4);
  });

  it("team_name returns that Team's routes, and an empty answer for a Team with none", async () => {
    expect(await matched({ team_name: 'alpha' })).toEqual([
      'oc_space#',
      'oc_space#omt_two',
    ]);
    expect(await matched({ team_name: 'no-such-team' })).toEqual([]);
  });

  it("chat_id returns the chat's own row together with every topic under it", async () => {
    expect(await matched({ chat_id: 'oc_space' })).toEqual([
      'oc_space#',
      'oc_space#omt_one',
      'oc_space#omt_two',
    ]);
  });

  it('thread_id pinpoints one topic', async () => {
    expect(await matched({ thread_id: 'omt_one' })).toEqual([
      'oc_space#omt_one',
    ]);
  });

  it('target_kind is the only way to ask for whole-chat rows alone', async () => {
    expect(await matched({ target_kind: 'group' })).toEqual([
      'oc_space#',
      'oc_other#',
    ]);
    expect(await matched({ target_kind: 'topic' })).toEqual([
      'oc_space#omt_one',
      'oc_space#omt_two',
    ]);
  });

  it('several filters narrow together, and matching nothing is an answer', async () => {
    expect(await matched({ chat_id: 'oc_space', team_name: 'alpha' })).toEqual([
      'oc_space#',
      'oc_space#omt_two',
    ]);
    expect(await matched({ chat_id: 'oc_other', team_name: 'alpha' })).toEqual(
      [],
    );
  });

  it('rejects a target_kind no binding can be installed with, naming what is accepted', () => {
    expect(() => listBindingsDef.parse({ target_kind: 'p2p' })).toThrow(
      /target_kind must be one of: group, topic/,
    );
  });

  it('advertises the four filters as optional', () => {
    const schema = listBindingsDef.inputSchema as {
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(Object.keys(schema.properties)).toEqual([
      'team_name',
      'chat_id',
      'thread_id',
      'target_kind',
    ]);
    expect(schema.required).toEqual([]);
  });

  it('narrows through the registered Dispatcher catalog, not only in the definition', async () => {
    // The registry advertises `def.inputSchema` and resolves the same object to
    // serve the call, so this is what proves the schema a Dispatcher reads is
    // the one its arguments are parsed against.
    const session = fakeSession();
    vi.spyOn(session.routing, 'listBindings').mockReturnValue(rows);

    const result = await mcpFor(session).invoke(
      {
        name: 'list_bindings',
        arguments: { team_name: 'alpha', target_kind: 'topic' },
      },
      { dispatcher_id: 'd1', channel_id: 'chan-1', caller: dispatcher },
    );

    expect(result).toMatchObject({
      ok: true,
      value: {
        bindings: [
          expect.objectContaining({
            chat_id: 'oc_space',
            thread_id: 'omt_two',
          }),
        ],
      },
    });
  });

  it('refuses a bad filter through the registered catalog without claiming success', async () => {
    const result = await mcpFor(fakeSession()).invoke(
      {
        name: 'list_bindings',
        arguments: { target_kind: 'p2p' },
      },
      { dispatcher_id: 'd1', channel_id: 'chan-1', caller: dispatcher },
    );

    expect(result).toMatchObject({
      ok: false,
      message: expect.stringContaining(
        'target_kind must be one of: group, topic',
      ),
    });
  });
});

function mcpFor(session: FeishuToolSession) {
  return createFeishuSessionMcp(
    session,
    new FeishuSessionExtensions(undefined, session.logger),
    createFeishuLifecycle(),
    session.logger,
  );
}

describe.each([dispatcher, teamLeader])('$kind binding receipts', (caller) => {
  const context = { dispatcher_id: 'd1', channel_id: 'chan-1', caller };

  it.each([null, 'omt_topic'])(
    'states the bound target (%s) and Team alongside notification guidance',
    async (threadId) => {
      const result = await mcpFor(fakeSession()).invoke(
        {
          name: 'bind_channel',
          arguments: {
            chat_id: 'oc_target',
            ...(threadId === null ? {} : { thread_id: threadId }),
            ...(caller.kind === 'dispatcher' ? { team_name: 'my-team' } : {}),
          },
        },
        context,
      );

      expect(result).toEqual({
        ok: true,
        value: {
          chat_id: 'oc_target',
          thread_id: threadId,
          team_name: 'my-team',
          previous_team_name: null,
        },
        text: expect.stringContaining(
          threadId === null
            ? 'Bound whole chat "oc\\_target" to Team "my-team".'
            : 'Bound topic "omt\\_topic" in chat "oc\\_target" to Team "my-team".',
        ),
      });
      expect(result).toMatchObject({
        text: expect.stringContaining(
          'no additional user notification is needed',
        ),
      });
      expect(result).toMatchObject({
        text: expect.stringMatching(
          /automatically.*notification card.*best-effort/,
        ),
      });
      if (result.ok) {
        expect(result.text).not.toContain('Previous binding:');
        expect(result.text).not.toContain('Group access:');
        expect(result.text).not.toMatch(/^\s*\{/);
      }
    },
  );

  it('forwards optional trust_group and require_mention (true/false/null) on whole-group binds and formats summary', async () => {
    const session = fakeSession();
    const spy = vi.spyOn(session.bindings, 'bindChannel').mockResolvedValue({
      team_name: 'my-team',
      previous_team_name: null,
      group_access: {
        trusted_group: true,
        require_mention: false,
        effective_require_mention: false,
      },
    });
    const result = await mcpFor(session).invoke(
      {
        name: 'bind_channel',
        arguments: {
          chat_id: 'oc_target',
          ...(caller.kind === 'dispatcher' ? { team_name: 'my-team' } : {}),
          trust_group: true,
          require_mention: false,
        },
      },
      context,
    );
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { kind: 'group', chatId: 'oc_target' },
        teamName: 'my-team',
        groupAccess: { trustGroup: true, requireMention: false },
      }),
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        group_access: {
          trusted_group: true,
          require_mention: false,
          effective_require_mention: false,
        },
      },
      text: expect.stringContaining(
        'Group access: trusted_group=true, require_mention=false.',
      ),
    });

    spy.mockResolvedValueOnce({
      team_name: 'my-team',
      previous_team_name: 'my-team',
      group_access: {
        trusted_group: false,
        require_mention: 'inherit',
        effective_require_mention: true,
      },
    });
    const inheritResult = await mcpFor(session).invoke(
      {
        name: 'bind_channel',
        arguments: {
          chat_id: 'oc_target',
          ...(caller.kind === 'dispatcher' ? { team_name: 'my-team' } : {}),
          trust_group: false,
          require_mention: null,
        },
      },
      context,
    );
    expect(inheritResult).toMatchObject({
      ok: true,
      text: expect.stringContaining(
        'Group access: trusted_group=false, require_mention=inherit (effective=true).',
      ),
    });
  });

  it('refuses trust_group, require_mention, or unmentioned_cooldown_ms on topic-only binds without calling bindChannel', async () => {
    const session = fakeSession();
    const spy = vi.spyOn(session.bindings, 'bindChannel');
    for (const extra of [
      { trust_group: true },
      { require_mention: false },
      { require_mention: null },
      { unmentioned_cooldown_ms: 10_000 },
      { unmentioned_cooldown_ms: null },
    ]) {
      const result = await mcpFor(session).invoke(
        {
          name: 'bind_channel',
          arguments: {
            chat_id: 'oc_target',
            thread_id: 'omt_topic',
            ...(caller.kind === 'dispatcher' ? { team_name: 'my-team' } : {}),
            ...extra,
          },
        },
        context,
      );
      expect(result).toMatchObject({
        ok: false,
        message: expect.stringContaining('whole-group bindings'),
      });
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('forwards optional unmentioned_cooldown_ms (int/null), validates bounds, and formats summary', async () => {
    const session = fakeSession();
    const spy = vi.spyOn(session.bindings, 'bindChannel').mockResolvedValue({
      team_name: 'my-team',
      previous_team_name: null,
      unmentioned_cooldown_ms: 15_000,
      effective_unmentioned_cooldown_ms: 15_000,
    });
    const setRes = await mcpFor(session).invoke(
      {
        name: 'bind_channel',
        arguments: {
          chat_id: 'oc_target',
          ...(caller.kind === 'dispatcher' ? { team_name: 'my-team' } : {}),
          unmentioned_cooldown_ms: 15_000,
        },
      },
      context,
    );
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { kind: 'group', chatId: 'oc_target' },
        teamName: 'my-team',
        unmentionedCooldownMs: 15_000,
        ...(caller.kind === 'team_leader'
          ? { forbidOtherTeamTopicsInChat: true }
          : {}),
      }),
    );
    expect(setRes).toMatchObject({
      ok: true,
      value: {
        unmentioned_cooldown_ms: 15_000,
        effective_unmentioned_cooldown_ms: 15_000,
      },
      text: expect.stringContaining(
        'Unmentioned cooldown: 15000ms (effective=15000ms).',
      ),
    });

    spy.mockResolvedValueOnce({
      team_name: 'my-team',
      previous_team_name: 'my-team',
      unmentioned_cooldown_ms: 'inherit',
      effective_unmentioned_cooldown_ms: 60_000,
    });
    const clearRes = await mcpFor(session).invoke(
      {
        name: 'bind_channel',
        arguments: {
          chat_id: 'oc_target',
          ...(caller.kind === 'dispatcher' ? { team_name: 'my-team' } : {}),
          unmentioned_cooldown_ms: null,
        },
      },
      context,
    );
    expect(clearRes).toMatchObject({
      ok: true,
      value: {
        unmentioned_cooldown_ms: 'inherit',
        effective_unmentioned_cooldown_ms: 60_000,
      },
      text: expect.stringContaining(
        'Unmentioned cooldown: inherit (effective=60000ms).',
      ),
    });

    spy.mockClear();
    for (const bad of [-1, 1.5, 2_147_483_648, '1000']) {
      const badRes = await mcpFor(session).invoke(
        {
          name: 'bind_channel',
          arguments: {
            chat_id: 'oc_target',
            ...(caller.kind === 'dispatcher' ? { team_name: 'my-team' } : {}),
            unmentioned_cooldown_ms: bad,
          },
        },
        context,
      );
      expect(badRes).toMatchObject({ ok: false });
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('reports the previous exact binding, including a same-Team rebind', async () => {
    const session = fakeSession();
    const previousTeam =
      caller.kind === 'dispatcher' ? 'earlier-team' : 'my-team';
    vi.spyOn(session.bindings, 'bindChannel').mockResolvedValue({
      team_name: 'my-team',
      previous_team_name: previousTeam,
    });
    const result = await mcpFor(session).invoke(
      {
        name: 'bind_channel',
        arguments: {
          chat_id: 'oc_target',
          thread_id: 'omt_topic',
          ...(caller.kind === 'dispatcher' ? { team_name: 'my-team' } : {}),
        },
      },
      context,
    );
    expect(result).toMatchObject({
      ok: true,
      value: { previous_team_name: previousTeam },
      text: expect.stringContaining(
        `Bound topic "omt\\_topic" in chat "oc\\_target" to Team "my-team". Previous binding: "${previousTeam}".`,
      ),
    });
  });

  it.each(['bind_channel', 'unbind_channel'])(
    'keeps actual and previous Team names literal in %s receipts',
    async (name) => {
      const session = fakeSession();
      vi.spyOn(session.bindings, 'bindChannel').mockResolvedValue({
        team_name: 'a-__bold__-1234',
        previous_team_name: 'www.example.com-5678',
      });
      vi.spyOn(session.bindings, 'unbindChannel').mockResolvedValue({
        team_name: 'a-__bold__-1234',
      });
      const result = await mcpFor(session).invoke(
        {
          name,
          arguments: {
            chat_id: 'www.example.com',
            thread_id: '[topic](url)',
            ...(name === 'bind_channel' && caller.kind === 'dispatcher'
              ? { team_name: 'a-__bold__-1234' }
              : {}),
          },
        },
        context,
      );
      expect(result).toMatchObject({
        ok: true,
        value: {
          chat_id: 'www.example.com',
          thread_id: '[topic](url)',
          team_name: 'a-__bold__-1234',
        },
        text:
          (name === 'bind_channel'
            ? 'Bound topic "\\[topic\\]\\(url\\)" in chat "www\\.example\\.com" to Team "a-\\_\\_bold\\_\\_-1234". Previous binding: "www\\.example\\.com-5678". '
            : 'Unbound topic "\\[topic\\]\\(url\\)" in chat "www\\.example\\.com" from Team "a-\\_\\_bold\\_\\_-1234". ') +
          'The system will automatically send a notification card on a best-effort basis; no additional user notification is needed.',
      });
      if (name === 'bind_channel') {
        expect(result).toMatchObject({
          value: { previous_team_name: 'www.example.com-5678' },
        });
      }
    },
  );

  it.each([
    { teamName: 'my-team', threadId: null },
    { teamName: 'my-team', threadId: 'omt_topic' },
    { teamName: null, threadId: null },
    { teamName: null, threadId: 'omt_topic' },
  ])(
    'adds factual unbinding guidance only for a removed route ($teamName, $threadId)',
    async ({ teamName, threadId }) => {
      const session = fakeSession();
      vi.spyOn(session.bindings, 'unbindChannel').mockResolvedValue({
        team_name: teamName,
      });
      const result = await mcpFor(session).invoke(
        {
          name: 'unbind_channel',
          arguments: {
            chat_id: 'oc_target',
            ...(threadId === null ? {} : { thread_id: threadId }),
          },
        },
        context,
      );

      expect(result).toMatchObject({
        ok: true,
        value: {
          chat_id: 'oc_target',
          thread_id: threadId,
          unbound: teamName !== null,
          team_name: teamName,
        },
      });
      if (teamName === null) {
        expect(result).not.toHaveProperty('text');
      } else {
        expect(result).toMatchObject({
          text: expect.stringContaining(
            threadId === null
              ? 'Unbound whole chat "oc\\_target" from Team "my-team".'
              : 'Unbound topic "omt\\_topic" in chat "oc\\_target" from Team "my-team".',
          ),
        });
        expect(result).toMatchObject({
          text: expect.stringContaining(
            'no additional user notification is needed',
          ),
        });
        expect(result).toMatchObject({
          text: expect.stringMatching(
            /automatically.*notification card.*best-effort/,
          ),
        });
      }
    },
  );

  it.each(['bind_channel', 'unbind_channel'])(
    'does not claim success for a refused %s call',
    async (name) => {
      const result = await mcpFor(fakeSession()).invoke(
        { name, arguments: {} },
        context,
      );
      expect(result).toMatchObject({
        ok: false,
        message: expect.stringContaining('chat_id'),
      });
      expect(result).not.toHaveProperty('text');
    },
  );

  it('does not attach binding guidance to other tools', async () => {
    const result = await mcpFor(fakeSession()).invoke(
      {
        name: 'ask_user_question',
        arguments: {
          chat_id: 'oc_target',
          questions: [
            {
              header: 'Choice',
              question: 'Which option?',
              options: [
                { label: 'First', description: 'The first option' },
                { label: 'Second', description: 'The second option' },
              ],
            },
          ],
        },
      },
      context,
    );
    expect(result.ok).toBe(true);
    expect(result).not.toHaveProperty('text');
  });
});

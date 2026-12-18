import type { Mention } from '@excitedjs/feishu-transport';
import parser from 'yargs-parser';
import type { FeishuBot } from './bot.js';

import { buildRunningTeamsCard } from './cards/running-teams.js';
import type { FeishuCoreCommands } from './feishu-core-commands.js';
import { errorMessage } from './feishu-submit.js';
import { leadingTextAfterMentions } from './introduce.js';
import type { FeishuBindingView, FeishuRoutingPlan } from './routing/index.js';
import type { FeishuBindingOperations } from './routing/operations.js';
import { containingChat, type FeishuTarget } from './routing/target.js';

export type FeishuSlashCommandName =
  'bind' | 'cot' | 'dissolve' | 'help' | 'stop' | 'teams';

export interface FeishuCotStatus {
  readonly enabled: boolean;
  readonly source: 'explicit' | 'default' | 'default_no_mention';
}

export interface FeishuCotControl {
  getTeamCotStatus(teamName: string, chatId?: string): Promise<FeishuCotStatus>;
  setTeamCotEnabled(
    teamName: string,
    enabled: boolean,
    chatId?: string,
  ): Promise<{
    enabled: boolean;
    changed: boolean;
    modeChangedOnly?: boolean;
  }>;
}

export interface FeishuSlashCommandInvocation {
  readonly name: FeishuSlashCommandName;
  /**
   * The positional arguments, in order.
   *
   * The parser's own result type is `{ _: Array<string | number>; [flag: string]: any }`,
   * and this seam is crossed by `FeishuInboundDelivery.command()`, the one call
   * from `inbound/` into `session/`.
   * Narrowing here keeps the `any` and the library's type out of both, and the
   * narrowing is honest: `parse-positional-numbers` is off, so every positional
   * is already a string. A row that wants a named flag adds a typed field.
   */
  readonly args: readonly string[];
  /** Named option flags parsed from the command line, present only when non-empty. */
  readonly flags?: readonly string[];
}

const PARSER_CONFIG = {
  configuration: { 'parse-positional-numbers': false },
} as const;

/**
 * What a command answers with, including answering with nothing.
 *
 * `silent` is a reply, not the absence of one: the command ran and succeeded,
 * and saying so would be the second message about one event. It stays inside
 * this union rather than becoming a nullable return so the render site keeps
 * one exhaustive decision instead of two.
 */
export type FeishuSlashCommandReply =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'card'; readonly card: unknown }
  | { readonly kind: 'silent' };

interface CommandContext {
  readonly args: readonly string[];
  readonly flags?: readonly string[];
  readonly target: FeishuTarget;
  /** The message this command was parsed from. */
  readonly messageId: string;
  readonly bindingOperations: Pick<FeishuBindingOperations, 'bindChannel'>;
  readonly plan: FeishuRoutingPlan;
  readonly commands: FeishuCoreCommands;
  readonly bindings: readonly FeishuBindingView[];
  readonly bot: Pick<FeishuBot, 'resolveChatName'>;
  readonly cotControl?: FeishuCotControl;
}

interface CommandDefinition {
  readonly usage: string;
  readonly summary: string;
  execute(context: CommandContext): Promise<FeishuSlashCommandReply>;
}

const COMMANDS: Readonly<Record<FeishuSlashCommandName, CommandDefinition>> = {
  bind: {
    usage: '/bind <team_name>',
    summary: 'Route this group to a Team.',
    async execute(context) {
      if ((context.flags?.length ?? 0) > 0) {
        return {
          kind: 'text',
          text: `Unsupported options for /bind. Usage: ${COMMANDS.bind.usage}`,
        };
      }
      if (context.args.length !== 1) {
        return { kind: 'text', text: `Usage: ${COMMANDS.bind.usage}` };
      }
      const teamName = context.args[0]!;
      // Every way this bind can be refused — a direct chat, a missing or
      // closed Team, the chat a Collaboration Space is registered on — is
      // stated by the layer that owns the fact and arrives here as a thrown
      // failure. This row adds no precondition of its own.
      // `/bind` always routes the containing chat (never a topic directly —
      // see its summary above), so there is no message id to give the bind
      // itself: a topic's own root, if any, was set when it was provisioned
      // or learned from a message in it, and `bindChannel` preserves it on its
      // own. `announceMessageId` is
      // this command's own message, used only if `/bind` was typed from
      // inside a topic that has no root of its own yet, so the receipt still
      // has one to reply under.
      await context.bindingOperations.bindChannel({
        target: containingChat(context.target),
        teamName,
        display: null,
        announceIn: context.target,
        announceMessageId: context.messageId,
      });
      return { kind: 'silent' };
    },
  },
  cot: {
    usage: '/cot [on|off]',
    summary: 'Show or toggle COT progress cards for this Team.',
    async execute(context) {
      if ((context.flags?.length ?? 0) > 0) {
        return {
          kind: 'text',
          text: `Unsupported options for /cot. Usage: ${COMMANDS.cot.usage}`,
        };
      }
      if (context.plan.kind !== 'bound') {
        return { kind: 'text', text: 'This conversation has no bound Team.' };
      }
      if (context.cotControl === undefined) {
        return {
          kind: 'text',
          text: 'COT control is unavailable in this session.',
        };
      }
      const teamName = context.plan.teamName;
      if (context.args.length === 0) {
        const status = await context.cotControl.getTeamCotStatus(
          teamName,
          context.target.chatId,
        );
        if (!status.enabled && status.source === 'default_no_mention') {
          return {
            kind: 'text',
            text: `COT cards for Team "${teamName}" are currently off (default when require_mention is false; use /cot on to enable).`,
          };
        }
        return {
          kind: 'text',
          text: `COT cards for Team "${teamName}" are currently ${status.enabled ? 'on' : 'off'}.`,
        };
      }
      if (context.args.length !== 1) {
        return { kind: 'text', text: `Usage: ${COMMANDS.cot.usage}` };
      }
      const mode = context.args[0]!.toLocaleLowerCase('en-US');
      if (mode !== 'on' && mode !== 'off') {
        return { kind: 'text', text: `Usage: ${COMMANDS.cot.usage}` };
      }
      const desired = mode === 'on';
      const result = await context.cotControl.setTeamCotEnabled(
        teamName,
        desired,
        context.target.chatId,
      );
      if (desired && result.modeChangedOnly === true) {
        return {
          kind: 'text',
          text: `COT cards for Team "${teamName}" are now on (public progress mode).`,
        };
      }
      return {
        kind: 'text',
        text: `COT cards for Team "${teamName}" are ${result.changed ? 'now' : 'already'} ${desired ? 'on' : 'off'}.`,
      };
    },
  },
  dissolve: {
    usage: '/dissolve',
    summary: "Dissolve this conversation's bound Team.",
    async execute(context) {
      if (context.plan.kind !== 'bound') {
        return { kind: 'text', text: 'This conversation has no bound Team.' };
      }
      await context.commands.teamDissolve({
        teamName: context.plan.teamName,
        note: 'Dissolved from the bound Feishu conversation.',
      });
      // The Team's close reaches this Channel as a `team.state` closed event,
      // which removes the routes and announces that to the conversation. A
      // receipt here would be the second message about the same event. Only
      // the accepted case is silent; a refusal still answers.
      return { kind: 'silent' };
    },
  },
  help: {
    usage: '/help',
    summary: 'Show this list.',
    execute: async () => ({
      kind: 'text',
      text: [
        '**Dreamux commands**',
        ...Object.values(COMMANDS).map(
          (command) => `- \`${command.usage}\` — ${command.summary}`,
        ),
      ].join('\n'),
    }),
  },
  stop: {
    usage: '/stop',
    summary: 'Interrupt the current turn in this conversation.',
    async execute(context) {
      if (context.plan.kind === 'provision') {
        return { kind: 'text', text: 'This conversation has no bound Team.' };
      }
      const outcome =
        context.plan.kind === 'bound'
          ? await context.commands.teamInterrupt(context.plan.teamName)
          : await context.commands.dispatcherInterrupt();
      return {
        kind: 'text',
        text:
          outcome.status === 'interrupted'
            ? 'Current turn interrupted.'
            : 'No turn is running.',
      };
    },
  },
  teams: {
    usage: '/teams',
    summary: 'List running Teams.',
    async execute(context) {
      const teams = await context.commands.teamList();
      const rows = teams.filter((team) => team.status === 'running');
      return {
        kind: 'card',
        card: await buildRunningTeamsCard({
          teams: rows,
          bindings: context.bindings,
          resolveChatName: (chatId) =>
            context.bot.resolveChatName?.(chatId) ?? Promise.resolve(undefined),
        }),
      };
    },
  },
};

export function detectFeishuSlashCommand(input: {
  messageType: string;
  rawContent: string;
  mentions: readonly Mention[];
  chatType: 'p2p' | 'group';
  botMentioned: boolean;
  senderKind: 'human' | 'bot';
}): FeishuSlashCommandInvocation | null {
  if (input.senderKind !== 'human') return null;
  if (input.chatType === 'group' && !input.botMentioned) return null;
  const text = leadingTextAfterMentions(
    input.messageType,
    input.rawContent,
    input.mentions,
  );
  if (text === null) return null;
  const lower = text.toLocaleLowerCase('en-US');
  // The table's keys are the command names, so there is nothing to keep in
  // agreement: `Object.keys` only loses the key type, which the table's own
  // `Record<FeishuSlashCommandName, …>` already proved.
  const names = Object.keys(COMMANDS) as FeishuSlashCommandName[];
  const name = names.find((name) => {
    const token = `/${name}`;
    return (
      lower.startsWith(token) &&
      (lower.length === token.length || /^\s/u.test(lower.slice(token.length)))
    );
  });
  if (name === undefined) return null;
  const parsed = parser(text.slice(name.length + 1), PARSER_CONFIG);
  const flags = Object.keys(parsed).filter((key) => key !== '_');
  return {
    name,
    args: parsed._.map((value) => String(value)),
    ...(flags.length > 0 ? { flags } : {}),
  };
}

export async function dispatchFeishuSlashCommand(
  invocation: FeishuSlashCommandInvocation,
  context: Omit<CommandContext, 'args' | 'flags'>,
): Promise<FeishuSlashCommandReply> {
  try {
    return await COMMANDS[invocation.name].execute({
      ...context,
      args: invocation.args,
      ...(invocation.flags !== undefined ? { flags: invocation.flags } : {}),
    });
  } catch (error) {
    return {
      kind: 'text',
      text: `Command /${invocation.name} failed: ${errorMessage(error)}`,
    };
  }
}

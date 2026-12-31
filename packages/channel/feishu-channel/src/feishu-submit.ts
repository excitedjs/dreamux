/**
 * What this Channel hands Core, and what it does with the answer.
 *
 * One flat submission and one small outcome, both owned here, because the
 * Command is generic: Core is given display attributes, faithful body text, a
 * standing reminder, and a stable source id, and it renders the provenance
 * envelope itself. Nothing about Feishu crosses.
 */
import type {
  ChannelCommandError,
  TeamSubmitResult,
} from '@excitedjs/dreamux-types';

import type { VisibleMessageAnchor } from './cot/recipients.js';
import type {
  FeishuSlashCommandInvocation,
  FeishuSlashCommandReply,
} from './feishu-slash-commands.js';
import type { FeishuTarget } from './routing/target.js';

/**
 * The standing note appended once after the envelope Core assembles.
 *
 * It states the two facts this Channel owns and the model cannot see: this
 * Feishu chat is the model's direct conversation interface with the user for
 * this session (not a separate third-party broadcast), and in a Feishu chat,
 * assistant text never reaches the human, so only a `reply` call does. Every
 * channel words its own, so it is passed as `reminder` and Core renders it as
 * the final `<reminder>` sibling. The Channel no longer spells the tag itself.
 */
export const CHANNEL_REMINDER =
  'This chat is your direct conversation interface with the user for this session. ' +
  'The user sees only what you send through the reply tool; your assistant text is not shown to them.';

/**
 * Standing reminder for an unmentioned ordinary human group delivery (or
 * aggregated batch) when effective `require_mention` is `false`.
 *
 * Tells the model the message(s) did not `@-mention` it and asks it to decide
 * whether a group reply is genuinely warranted, suppressing automatic replies
 * to casual chat or messages addressed to other people/bots while keeping the
 * reply-tool visibility fact intact.
 */
export const UNMENTIONED_GROUP_CHANNEL_REMINDER =
  'This group message did not @-mention you (and may be addressed to someone else or general group chatter). ' +
  'Decide for yourself whether a reply in the group is genuinely needed — stay silent for casual chat, ' +
  'acknowledgements, messages directed at other people or bots, or topics outside your current work. ' +
  'If no response is warranted, end your turn without calling the reply tool. ' +
  'When you do respond, the group sees only what you send through the reply tool; your assistant text is not shown to them.';

/**
 * The standing note for a turn a document comment woke.
 *
 * The chat reminder would be false here: the `reply` tool has no target in a
 * document, and no tool on this Channel writes a comment. That consequence is
 * the whole of it. Everything else about the comment is already on the
 * envelope Core renders, and what to do with it is the receiving agent's
 * decision, not a procedure this Channel teaches.
 */
export const DOC_COMMENT_REMINDER =
  'This turn came from a comment on a Feishu document, not from a chat. ' +
  'The reply tool does not reach that document; lark-cli reads and writes document comments.';

/**
 * The same note for a comment no subscription claims.
 *
 * It adds the one fact a cold open has and a subscribed delivery does not:
 * nothing here follows this document, so the recipient has no standing reason
 * to be reading it and the mention is the whole of why it was delivered here.
 * The sentence is only true on the path that checks `mentionedBot`, which is
 * the only path that carries it.
 */
export const DOC_COMMENT_COLD_OPEN_REMINDER =
  `${DOC_COMMENT_REMINDER} ` +
  'No recipient is subscribed to this document; it reached you because the comment @-mentioned this bot.';

/**
 * The submission fields one submit Command carries: everything Core reads, and
 * nothing about how this Channel presents the turn.
 *
 * It is separate from `FeishuSubmission` below because presentation and payload
 * are independent axes. The two shapes this Channel produces for ordinary
 * traffic differ only in their presentation branch, and an extension's
 * expected-Team delivery has no presentation branch at all while handing Core
 * the same payload. `FeishuCoreCommands` consumes this shape, never the union.
 */
export interface FeishuSubmissionPayload {
  readonly attrs: Readonly<Record<string, string>>;
  readonly text: string;
  readonly reminder: string;
  /** The identity Core deduplicates a repeat on. */
  readonly sourceId: string;
}

/**
 * One submission, in one of the two shapes this Channel can produce.
 *
 * It is a union rather than one shape with a nullable anchor because the anchor
 * is not optional information — it is what separates a turn the operator can
 * already see in a chat from one that happened in a document. A nullable field
 * would let a later caller forget the branch and open a chain-of-thought card
 * with nowhere to hang it; a union does not compile.
 */
export type FeishuSubmission =
  | (FeishuSubmissionPayload & {
      readonly kind: 'chat';
      /** The visible Feishu message this turn's presentation hangs under. */
      readonly anchor: Omit<VisibleMessageAnchor, 'servingTarget'>;
      /** True only when the inbound chat message explicitly `@`-mentioned this bot. */
      readonly mentioned?: boolean;
    })
  | (FeishuSubmissionPayload & { readonly kind: 'doc_comment' });

/** A submission that came from a chat, and therefore carries a visible anchor. */
export type FeishuChatSubmission = Extract<FeishuSubmission, { kind: 'chat' }>;

/**
 * The one place a chat-sourced submission is assembled — the ordinary inbound
 * pipeline and every card-driven delivery (an ask-user answer, an extension's
 * forwarded card action) both hand this their own `attrs`/`text`/`sourceId`/
 * `anchor` and get back the same envelope shape, instead of each writing out
 * `kind: 'chat'` and the standing reminder by hand.
 */
export function chatSubmission(input: {
  attrs: Readonly<Record<string, string>>;
  text: string;
  sourceId: string;
  anchor: Omit<VisibleMessageAnchor, 'servingTarget'>;
  reminder?: string;
  mentioned?: boolean;
}): FeishuChatSubmission {
  return {
    kind: 'chat',
    attrs: input.attrs,
    text: input.text,
    reminder: input.reminder ?? CHANNEL_REMINDER,
    sourceId: input.sourceId,
    anchor: input.anchor,
    ...(input.mentioned === true ? { mentioned: true } : {}),
  };
}

/**
 * What a submit Command itself answers — the subset of `FeishuSubmitOutcome`
 * that comes from Core rather than from this Channel's own provisioning run.
 *
 * It is named once because two callers now produce it: the ordinary submitter
 * and an extension's expected-Team delivery. `team.submit` and
 * `dispatcher.submit` both answer it, and neither may widen it into the
 * provisioning-only `unsubmitted` member below.
 */
export type FeishuCommandSubmitOutcome =
  | { readonly status: 'submitted'; readonly turnId: string | null }
  /**
   * Core put the message into the recipient's history without opening a turn,
   * because it was news rather than a request. It was delivered — the opposite
   * of `duplicate` — but nothing will answer it, so there is no turn to name.
   */
  | { readonly status: 'appended' }
  | { readonly status: 'duplicate' | 'stopped' }
  | {
      readonly status: 'failed' | 'ambiguous';
      readonly error: ChannelCommandError | null;
    }
  /**
   * A proven pre-admission rejection of a named Team: Core resolved the Team
   * and refused before creating anything. Under a `bound` plan it proves no
   * turn was accepted, so that path drops the stale row and delivers the
   * message once to the Dispatcher Agent instead. Under a `provision` plan it
   * is answered in place with a failure notice and reconciles no route.
   */
  | {
      readonly status: 'rejected';
      readonly code: 'TEAM_NOT_FOUND' | 'TEAM_CLOSED';
      readonly message: string;
    }
  /**
   * Any other failure, including an unknown boundary. Never retried and never
   * re-routed: once Core has been called, a failure proves nothing about
   * whether a turn exists, and this Channel does not deliver a message a
   * second time on a guess.
   */
  | {
      readonly status: 'error';
      readonly message: string;
      /**
       * The Command error's own code, when it carried one. A caller that has to
       * tell a shutdown refusal from a real failure needs this: the message is
       * prose, and `SERVER_SHUTTING_DOWN` is a fact Core states.
       */
      readonly code?: string;
    };

export type FeishuSubmitOutcome =
  | FeishuCommandSubmitOutcome
  /**
   * Automatic provisioning produced no recipient, and `team.submit` was never
   * invoked for this message.
   *
   * It proves Core admitted nothing, but no Dispatcher fallback follows it: a
   * Collaboration Space message that cannot be provisioned answers the
   * triggering message with a failure notice instead. The proof is what makes
   * the notice honest, not the failure: it exists only while no Command has
   * been sent.
   */
  | { readonly status: 'unsubmitted'; readonly message: string }
  /**
   * The session had already begun tearing down, so no Command was sent and
   * nothing was attempted.
   *
   * This is a distinct fact from `error`, and the difference is what a caller
   * owes it: an `error` is a delivery that was tried and failed and is worth a
   * failure record, while this one is work that was stopped before it started
   * and is worth a plain record of what was lost. Keeping it in the union is
   * what lets every delivery path answer that question from the outcome itself
   * instead of asking a lifecycle it does not otherwise own.
   */
  | FeishuNotAttempted;

/**
 * The one outcome that means "nothing left this process".
 *
 * Named so a narrower union can widen to include it without restating the
 * shape, and so a caller can say which of the closed-session answers it
 * produces.
 */
interface FeishuNotAttempted {
  readonly status: 'not_attempted';
  readonly reason: 'closed';
}

/**
 * What one extension's expected-Team delivery answers.
 *
 * The command outcome, unchanged, or a refusal this Channel made without
 * invoking Core at all: `closed` once the instance began closing, and
 * `binding_changed` when the conversation no longer routes to the expected
 * Team. A refusal therefore proves this operation sent nothing, which no Core
 * answer above establishes — and it is not provisioning's `unsubmitted`, which
 * is a fact about a provisioning run that produced no recipient.
 */
export type FeishuBoundTeamSubmitOutcome =
  | FeishuCommandSubmitOutcome
  | {
      readonly status: 'refused';
      readonly reason: 'closed' | 'binding_changed';
    };

/**
 * What one outcome is, once the question is what a log line owes it.
 *
 * Fewer kinds than statuses, because several statuses answer the same question:
 * `duplicate` and `stopped` are both Core declining to open a turn, and
 * `failed` / `unsubmitted` / `error` are all a submission that did not happen,
 * carrying its reason under different field names. The rest stay alone because
 * a reader would otherwise get each one wrong. `rejected` is a decision Core
 * made before admitting anything, not a fault of this delivery. `ambiguous`
 * proves nothing about whether a turn exists — which is why
 * `submissionProvesNoAdmission` excludes it — so reporting it as a failed
 * delivery is exactly as false as reporting it as a delivered one.
 * `not_attempted` never left this process, so it is neither a delivery nor a
 * failure — but it is still a record, at `info`, because the message it
 * happened to is gone.
 *
 * The counts are deliberately not written here: they went stale twice. What a
 * maintainer needs is the rule, and the rule is that a new status either joins
 * a kind whose question it answers or earns its own.
 *
 * It lives beside the union because the classification is one fact about the
 * union, and the two delivery paths that render it had already drifted: the
 * chat path told all five apart, while the document path called everything but
 * a rejection a success. What belongs at each path is its wording, and nothing
 * else.
 */
export interface SubmitOutcomeReport {
  readonly kind:
    | 'submitted'
    | 'appended'
    | 'not_admitted'
    | 'rejected'
    | 'ambiguous'
    | 'failed'
    /**
     * Nothing was sent: the session was already closing.
     *
     * Not a failure, and not silence either. A message this happened to is
     * gone — the platform will not deliver it again — so the one thing an
     * operator must be able to do is find it by id. `info` is what a stock
     * install keeps; `debug` would drop the only record of a lost message,
     * which is worse than the failure line this kind replaced.
     */
    | 'not_attempted';
  readonly level: 'info' | 'warn' | 'error';
  readonly fields: Readonly<Record<string, unknown>>;
}

/** The message each kind is written with, in one path's own words. */
export type SubmitOutcomeMessages = Readonly<
  Record<SubmitOutcomeReport['kind'], string>
>;

export function describeSubmitOutcome(
  outcome: FeishuSubmitOutcome,
): SubmitOutcomeReport {
  switch (outcome.status) {
    case 'submitted':
      return {
        kind: 'submitted',
        level: 'info',
        fields: { turn_id: outcome.turnId },
      };
    case 'appended':
      // Delivered, but it opened no turn. Reporting it as `not_admitted`
      // would say the opposite of what happened.
      return {
        kind: 'appended',
        level: 'info',
        fields: { status: outcome.status },
      };
    case 'duplicate':
    case 'stopped':
      return {
        kind: 'not_admitted',
        level: 'info',
        fields: { status: outcome.status },
      };
    case 'rejected':
      return {
        kind: 'rejected',
        level: 'warn',
        fields: { code: outcome.code, err: { message: outcome.message } },
      };
    case 'ambiguous':
    case 'failed':
      return {
        kind: outcome.status === 'ambiguous' ? 'ambiguous' : 'failed',
        level: 'error',
        fields: {
          status: outcome.status,
          err: { message: outcome.error?.message ?? 'unknown' },
        },
      };
    case 'not_attempted':
      return {
        kind: 'not_attempted',
        level: 'info',
        fields: { status: outcome.status, reason: outcome.reason },
      };
    case 'error':
    case 'unsubmitted':
      return {
        kind: 'failed',
        level: 'error',
        fields: { status: outcome.status, err: { message: outcome.message } },
      };
    default: {
      // A status this classification has never seen is a compile error, not a
      // silent `failed`. Without this, a future status carrying a `message`
      // would fall through and be filed at `error` level — the false record
      // `not_attempted` exists to prevent, reintroduced by omission.
      const unclassified: never = outcome;
      return unclassified;
    }
  }
}

/**
 * Read Core's answer to a submit Command as one of this Channel's outcomes.
 *
 * Both `team.submit` and `dispatcher.submit` return the same receipt, so one
 * mapping serves both. The mapping is the whole of what a submission result
 * means here: outcomes proven unadmitted (`submissionProvesNoAdmission`) abort
 * `/cot off` `Get` reactions and let stale Team routes fall back to the
 * Dispatcher (COT itself opens only on Core's `teammate.input`), while an
 * ambiguous result proves nothing and leaves receipt state unchanged.
 */
export function submitOutcome(
  result: TeamSubmitResult,
): FeishuCommandSubmitOutcome {
  switch (result.status) {
    case 'submitted':
      return { status: 'submitted', turnId: result.turn_id ?? null };
    case 'appended':
    case 'duplicate':
    case 'stopped':
      return { status: result.status };
    default:
      return { status: result.status, error: result.error ?? null };
  }
}

export function submissionProvesNoAdmission(
  outcome: FeishuSubmitOutcome,
): boolean {
  return (
    outcome.status === 'rejected' ||
    outcome.status === 'failed' ||
    outcome.status === 'stopped'
  );
}

/** Read a rejected Command's code without assuming an error class. */
export function commandErrorCode(error: unknown): string | null {
  if (error === null || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code !== '' ? code : null;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type FeishuExpectedRoute =
  | { readonly kind: 'bound'; readonly teamName: string }
  | { readonly kind: 'provision'; readonly spaceId: string }
  | { readonly kind: 'dispatcher' };

export interface FeishuInboundDelivery {
  /** Committed Team currently bound to `target` (exact or inherited), or `null` if unbound. */
  boundTeamName(target: FeishuTarget): string | null;
  /** Whether `target` currently resolves to a committed Team binding (exact or inherited). */
  isBoundTarget(target: FeishuTarget): boolean;
  /** Snapshot the expected routing outcome (`bound`, `provision`, or `dispatcher`) before async work. */
  expectedRoute(
    target: FeishuTarget,
    canProvision: boolean,
  ): FeishuExpectedRoute;
  /** Whether committed routing still matches `expected` (including a shared provisioning run installing its Team). */
  matchesExpectedRoute(
    target: FeishuTarget,
    canProvision: boolean,
    expected: FeishuExpectedRoute,
  ): boolean;
  /**
   * Tell routing that an accepted message sits in `target`, so a topic route
   * that has no reply root yet can take one from it.
   *
   * `rootId` is the topic root the event names, when it names one; without it
   * the message itself is the address. Never rejects: a route that cannot
   * record a root costs a later notice its landing, not this message its
   * delivery.
   */
  learnTopicRoot(input: {
    target: FeishuTarget;
    messageId: string;
    rootId: string | undefined;
  }): Promise<void>;
  command(input: {
    command: FeishuSlashCommandInvocation;
    target: FeishuTarget;
    canProvision: boolean;
    /**
     * The message the command was parsed from. A command whose own effect
     * announces into a conversation with no root of its own yet (a topic
     * `/bind` is typed in but does not itself bind) can still reply under
     * this, instead of that announcement going unsent.
     */
    messageId: string;
    /** When set, abort command execution if committed routing no longer matches this expected route. */
    expectedRoute?: FeishuExpectedRoute;
  }): Promise<FeishuSlashCommandReply>;
  /**
   * Route one built submission and answer with what Core said.
   *
   * Every plan except `provision` reaches a recipient: the Dispatcher Agent for
   * a target no binding or Collaboration Space claims or for a route that
   * turned out stale, or the bound Team's TeamLeader. A provisioning run that
   * never produces a Team answers `unsubmitted` (or `rejected` when the
   * just-provisioned Team refuses the submission), and the inbound path posts a
   * failure notice under the triggering message instead. `canProvision` is the
   * projection's fresh eligibility observation: only a still-unbound topic in
   * a currently verified topic message format may enter provisioning.
   */
  deliver(input: {
    target: FeishuTarget;
    canProvision: boolean;
    submission: FeishuChatSubmission;
    /** When set, abort delivery if committed routing no longer matches this expected route. */
    expectedRoute?: FeishuExpectedRoute;
    /** When false, never fall back to Dispatcher on pre-admission Team rejection. */
    allowDispatcherFallback?: boolean;
    /** Re-checked after stale-route cleanup before any Dispatcher fallback. */
    canFallbackToDispatcher?: () => Promise<boolean>;
  }): Promise<FeishuSubmitOutcome>;
}

/** Owns conversation routing for accepted messages and slash commands. */
import type { DreamuxLogger } from '@excitedjs/dreamux-types';
import type { FeishuBot } from '../bot.js';
import type { FeishuCoreCommands } from '../feishu-core-commands.js';
import type { FeishuProvisioning } from '../feishu-provisioning.js';
import {
  dispatchFeishuSlashCommand,
  type FeishuCotControl,
  type FeishuSlashCommandInvocation,
  type FeishuSlashCommandReply,
} from '../feishu-slash-commands.js';
import {
  errorMessage,
  type FeishuChatSubmission,
  type FeishuExpectedRoute,
  type FeishuInboundDelivery,
  type FeishuSubmitOutcome,
} from '../feishu-submit.js';
import type { FeishuRouting } from '../routing/index.js';
import {
  rejectedDeliveryNotice,
  type FeishuBindingOperations,
} from '../routing/operations.js';
import { describeTarget, type FeishuTarget } from '../routing/target.js';
import type { FeishuTeamSubmitter } from '../session/submitter.js';

export class FeishuInboundRouter implements FeishuInboundDelivery {
  constructor(
    private readonly opts: {
      log: DreamuxLogger;
      routing: FeishuRouting;
      bindings: FeishuBindingOperations;
      commands: FeishuCoreCommands;
      bot: FeishuBot;
      provisioning: FeishuProvisioning;
      submitter: FeishuTeamSubmitter;
      cotControl?: FeishuCotControl;
    },
  ) {}

  boundTeamName(target: FeishuTarget): string | null {
    const plan = this.opts.routing.plan(target, false);
    return plan.kind === 'bound' ? plan.teamName : null;
  }

  isBoundTarget(target: FeishuTarget): boolean {
    return this.boundTeamName(target) !== null;
  }

  expectedRoute(
    target: FeishuTarget,
    canProvision: boolean,
  ): FeishuExpectedRoute {
    const plan = this.opts.routing.plan(target, canProvision);
    if (plan.kind === 'bound') {
      return { kind: 'bound', teamName: plan.teamName };
    }
    if (plan.kind === 'provision') {
      return { kind: 'provision', spaceId: plan.space.space_id };
    }
    return { kind: 'dispatcher' };
  }

  matchesExpectedRoute(
    target: FeishuTarget,
    canProvision: boolean,
    expected: FeishuExpectedRoute,
  ): boolean {
    const plan = this.opts.routing.plan(target, canProvision);
    switch (expected.kind) {
      case 'bound':
        return plan.kind === 'bound' && plan.teamName === expected.teamName;
      case 'dispatcher':
        return plan.kind === 'dispatcher';
      case 'provision':
        if (plan.kind === 'provision') {
          return plan.space.space_id === expected.spaceId;
        }
        if (plan.kind === 'bound' && plan.matched.kind === 'topic') {
          return (
            this.opts.routing.bindingFor(target)?.space_id === expected.spaceId
          );
        }
        return false;
    }
  }

  /**
   * An accepted message in a topic that has its own route is a message the
   * Channel can reply under, which a route bound by a tool or written before
   * roots were persisted does not have. The topic's root is the one the event
   * names; a message that names none is the topic's first, and is its own
   * root. A row that already has a root, or a target with no row of its own
   * (a topic served by its parent group), is left alone.
   */
  async learnTopicRoot(input: {
    target: FeishuTarget;
    messageId: string;
    rootId: string | undefined;
  }): Promise<void> {
    try {
      await this.opts.routing.fillTopicRoot(
        input.target,
        input.rootId ?? input.messageId,
      );
    } catch (error) {
      this.opts.log.warn(
        {
          target: describeTarget(input.target),
          message_id: input.messageId,
          err: { message: errorMessage(error) },
        },
        'could not record the reply root of a Feishu topic route',
      );
    }
  }

  /** Execute a recognized command after route projection, without submission. */
  async command(input: {
    command: FeishuSlashCommandInvocation;
    target: FeishuTarget;
    canProvision: boolean;
    messageId: string;
    expectedRoute?: FeishuExpectedRoute;
  }): Promise<FeishuSlashCommandReply> {
    if (
      input.expectedRoute !== undefined &&
      !this.matchesExpectedRoute(
        input.target,
        input.canProvision,
        input.expectedRoute,
      )
    ) {
      return { kind: 'silent' };
    }
    const plan = this.opts.routing.plan(input.target, input.canProvision);
    return dispatchFeishuSlashCommand(input.command, {
      plan,
      target: input.target,
      messageId: input.messageId,
      bindingOperations: this.opts.bindings,
      bindings: this.opts.routing.listBindings(),
      // A rejected Core command does not reconcile this Channel's routing. It is not
      // proof the route is finished — `TEAM_CLOSED` is raised for a dissolve
      // that is still only pending, and a dissolve that then fails lowers the
      // fence and leaves the Team open again (`TeamService.runDissolve`). The
      // two paths that do reconcile hold the proof this one lacks: the final
      // `team.state` for closure, a rejected delivery for a row pointing at
      // nothing. Removing rows here would take the announcement away from
      // both, because the first remover is the only one with anything to
      // announce.
      commands: this.opts.commands,
      bot: this.opts.bot,
      ...(this.opts.cotControl !== undefined
        ? { cotControl: this.opts.cotControl }
        : {}),
    });
  }

  /**
   * Deliver one accepted message wherever this Channel routes it.
   *
   * `dispatcher` goes to the Dispatcher Agent; `bound` goes to the named Team,
   * and a pre-admission `TEAM_NOT_FOUND`/`TEAM_CLOSED` drops the stale routes
   * and falls back once to the Dispatcher Agent; `provision` runs automatic
   * provisioning and its outcome is final — `unsubmitted`/`rejected` get no
   * Dispatcher fallback, the inbound path posts a failure notice instead.
   */
  async deliver(input: {
    target: FeishuTarget;
    canProvision: boolean;
    submission: FeishuChatSubmission;
    expectedRoute?: FeishuExpectedRoute;
    allowDispatcherFallback?: boolean;
    canFallbackToDispatcher?: () => Promise<boolean>;
  }): Promise<FeishuSubmitOutcome> {
    if (
      input.expectedRoute !== undefined &&
      !this.matchesExpectedRoute(
        input.target,
        input.canProvision,
        input.expectedRoute,
      )
    ) {
      return { status: 'stopped' };
    }
    const plan = this.opts.routing.plan(input.target, input.canProvision);
    const { submission } = input;
    if (plan.kind === 'dispatcher') {
      return this.opts.submitter.submit(null, submission, null);
    }
    if (plan.kind === 'provision') {
      return this.opts.provisioning.provisionForInbound({
        space: plan.space,
        target: input.target,
        display: null,
        submission,
      });
    }
    const outcome = await this.opts.submitter.submit(
      plan.teamName,
      submission,
      plan.matched,
    );
    if (outcome.status !== 'rejected') return outcome;
    await this.opts.bindings.forgetTeamRoutes(
      plan.teamName,
      rejectedDeliveryNotice(outcome.code),
    );
    if (input.allowDispatcherFallback === false) {
      return outcome;
    }
    if (input.expectedRoute !== undefined) {
      // Never fall back to Dispatcher if another Team now owns the route,
      // and never let removed binding-level trust authorize Dispatcher fallback.
      const postPlan = this.opts.routing.plan(input.target, false);
      if (postPlan.kind !== 'dispatcher') {
        return outcome;
      }
      if (
        input.canFallbackToDispatcher !== undefined &&
        !(await input.canFallbackToDispatcher())
      ) {
        return outcome;
      }
    }
    return this.opts.submitter.submit(null, submission, null);
  }
}

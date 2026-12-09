import type {
  AgentActivityPage,
  AgentRuntime,
  AgentRuntimeCreateContext,
  AgentRuntimeProvider,
  AgentRuntimeSubmissionInput,
  RuntimeAdmission,
} from '@excitedjs/dreamux-types';

import {
  controllableRuntimeSubmission,
  type ControllableRuntimeSubmission,
} from './runtime-submission.js';

export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

export interface ControlledRuntimePlan {
  readonly continuity?: 'fresh' | 'resumed';
  readonly sessionId?: string;
  readonly publishReady?: boolean;
  readonly startBarrier?: Promise<void>;
  readonly stopAbortsStart?: boolean;
  readonly delayedAdmission?: Promise<RuntimeAdmission>;
  readonly stopBarrier?: Promise<void>;
  readonly stopFailures?: readonly Error[];
}

export class ControlledRuntime {
  readonly inputs: string[] = [];
  readonly submissions: ControllableRuntimeSubmission[] = [];
  readonly startStarted = deferred<void>();
  readonly submitStarted = deferred<void>();
  readonly stopStarted = deferred<void>();
  readonly secondStopStarted = deferred<void>();
  stopCount = 0;
  private delayedAdmission: Promise<RuntimeAdmission> | null;
  private readonly startBarrier: Promise<void> | null;
  private readonly stopBarrier: Promise<void> | null;
  private readonly stopFailures: Error[];
  private abortStart: ((error: Error) => void) | null = null;

  constructor(
    readonly context: AgentRuntimeCreateContext<unknown>,
    private readonly plan: ControlledRuntimePlan,
  ) {
    this.delayedAdmission = plan.delayedAdmission ?? null;
    this.startBarrier = plan.startBarrier ?? null;
    this.stopBarrier = plan.stopBarrier ?? null;
    this.stopFailures = [...(plan.stopFailures ?? [])];
  }

  readonly runtime: AgentRuntime = {
    start: async () => {
      this.startStarted.resolve();
      if (this.startBarrier !== null) {
        if (this.plan.stopAbortsStart) {
          await new Promise<void>((resolve, reject) => {
            this.abortStart = reject;
            void this.startBarrier!.then(resolve, reject);
          });
        } else {
          await this.startBarrier;
        }
      }
      if (this.plan.sessionId !== undefined) {
        await this.context.state.publish({
          kind: 'session',
          sessionId: this.plan.sessionId,
        });
      }
      if (this.plan.publishReady) {
        await this.context.state.publish({ kind: 'status', status: 'ready' });
      }
      return { continuity: this.plan.continuity ?? 'fresh' };
    },
    submit: (input) => this.submit(input),
    interrupt: async () => ({ status: 'idle' }),
    stop: () => this.stop(),
  };

  private async submit(
    input: AgentRuntimeSubmissionInput,
  ): Promise<RuntimeAdmission> {
    this.inputs.push(input.text);
    this.submitStarted.resolve();
    const delayed = this.delayedAdmission;
    if (delayed !== null) {
      this.delayedAdmission = null;
      return delayed;
    }
    const submission = controllableRuntimeSubmission();
    this.submissions.push(submission);
    if (input.text.startsWith('<task-notification>')) submission.complete(null);
    return { status: 'submitted', submission: submission.submission };
  }

  private async stop(): Promise<void> {
    this.stopCount += 1;
    this.stopStarted.resolve();
    if (this.stopCount >= 2) this.secondStopStarted.resolve();
    this.abortStart?.(new Error('runtime stopped during start'));
    await this.stopBarrier;
    const failure = this.stopFailures.shift();
    if (failure !== undefined) throw failure;
    for (const submission of this.submissions) submission.stop();
  }
}

export class ControlledRuntimeProvider implements AgentRuntimeProvider<unknown> {
  readonly runtimes: ControlledRuntime[] = [];
  private readonly plans: ControlledRuntimePlan[] = [];

  async readRecentActivity(): Promise<AgentActivityPage> {
    return { records: [], truncated: false };
  }

  async createRuntime(
    context: AgentRuntimeCreateContext<unknown>,
  ): Promise<AgentRuntime> {
    const runtime = new ControlledRuntime(context, this.plans.shift() ?? {});
    this.runtimes.push(runtime);
    return runtime.runtime;
  }

  planNext(plan: ControlledRuntimePlan): void {
    this.plans.push(plan);
  }
}

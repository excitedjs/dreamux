import {
  SwarmDomainError,
  type JsonRecord,
  type SwarmEvent,
  type SwarmPlanContent,
  type SwarmPlanFile,
} from './types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

export function parsePlanContent({
  goal = null,
  tasks = {},
  threads = [],
}: {
  readonly goal?: unknown;
  readonly tasks?: unknown;
  readonly threads?: unknown;
}): SwarmPlanContent {
  if (
    goal !== null &&
    (!isRecord(goal) ||
      !isNonEmptyString(goal['title']) ||
      !isOptionalString(goal['line']) ||
      Object.keys(goal).some((key) => key !== 'title' && key !== 'line'))
  ) {
    throw new SwarmDomainError(
      'goal must be null or an object with a non-empty title and an optional line',
    );
  }
  if (
    !isRecord(tasks) ||
    !Object.entries(tasks).every(
      ([name, description]) =>
        isNonEmptyString(name) && isNonEmptyString(description),
    )
  ) {
    throw new SwarmDomainError(
      'tasks must map non-empty names to non-empty descriptions',
    );
  }
  if (!Array.isArray(threads)) {
    throw new SwarmDomainError('threads must be an array');
  }
  const parsedThreads = threads.map((thread: unknown) => {
    if (!isRecord(thread)) {
      throw new SwarmDomainError('each thread must be an object');
    }
    const { id, title, goal, tasks } = thread;
    if (
      !isNonEmptyString(id) ||
      !isNonEmptyString(title) ||
      !isOptionalString(goal) ||
      !Array.isArray(tasks) ||
      !tasks.every(isNonEmptyString) ||
      Object.keys(thread).some(
        (key) => !['id', 'title', 'goal', 'tasks'].includes(key),
      )
    ) {
      throw new SwarmDomainError(
        'each thread needs a non-empty id and title, an optional goal, and an array of task names',
      );
    }
    return { id, title, ...(goal !== undefined ? { goal } : {}), tasks };
  });
  return {
    goal: goal as SwarmPlanContent['goal'],
    tasks: tasks as SwarmPlanContent['tasks'],
    threads: parsedThreads,
  };
}

export function loadPlan(raw: unknown): SwarmPlanFile {
  if (raw === null) {
    return {
      version: 1,
      goal: null,
      tasks: {},
      threads: [],
      updatedAt: Date.now(),
    };
  }
  if (
    !isRecord(raw) ||
    raw['version'] !== 1 ||
    typeof raw['updatedAt'] !== 'number'
  ) {
    throw new Error('corrupted plan.json: expected version 1 plan object');
  }
  try {
    return {
      ...parsePlanContent(raw),
      version: 1,
      updatedAt: raw['updatedAt'],
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`corrupted plan.json: ${detail}`);
  }
}

export interface SwarmPlanStore {
  withLock<T>(fn: () => Promise<T>): Promise<T>;
  currentPlan(): SwarmPlanFile;
  savePlan(content: SwarmPlanContent): Promise<SwarmPlanFile>;
}

/** Read or replace the persisted Overview plan, emitting only on writes. */
export async function manageSwarmPlan(
  deps: {
    readonly store: SwarmPlanStore;
    readonly dispatcherId: string;
    readonly teamId: string;
    readonly emit: (event: SwarmEvent) => void;
  },
  content?: SwarmPlanContent,
): Promise<JsonRecord> {
  const plan = await deps.store.withLock(async () =>
    content === undefined
      ? deps.store.currentPlan()
      : deps.store.savePlan(content),
  );
  if (content !== undefined) {
    deps.emit({
      kind: 'plan.updated',
      dispatcherId: deps.dispatcherId,
      teamId: deps.teamId,
      plan,
    });
  }
  return plan;
}

import type { SwarmPlanContent, SwarmPlanFile } from './types.js';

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
    throw new Error(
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
    throw new Error('tasks must map non-empty names to non-empty descriptions');
  }
  if (!Array.isArray(threads)) throw new Error('threads must be an array');
  const parsedThreads = threads.map((thread: unknown) => {
    if (!isRecord(thread)) throw new Error('each thread must be an object');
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
      throw new Error(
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
  if (
    isRecord(raw) &&
    raw['version'] === 1 &&
    typeof raw['updatedAt'] === 'number'
  ) {
    try {
      return {
        ...parsePlanContent(raw),
        version: 1,
        updatedAt: raw['updatedAt'],
      };
    } catch {
      // The alpha format used a text goal, a task array, and channel-bound threads.
    }
  }
  return {
    version: 1,
    goal: null,
    tasks: {},
    threads: [],
    updatedAt: Date.now(),
  };
}

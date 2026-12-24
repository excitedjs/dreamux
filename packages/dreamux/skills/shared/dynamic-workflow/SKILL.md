---
name: dynamic-workflow
description: "How to write a Dreamux workflow script for workflow_run. Load when about to write or run a workflow script; not needed for any other tool."
---

# Dynamic Workflow

Use a workflow when the coordination graph is known up front: several independent
investigations, repeated work over a list, or multiple stages that should run in
the background and return one combined result. Use ordinary `spawn` and `send`
when the next instruction depends on an interactive review of the previous turn.

Without `repo` or `isolation`, workflow agents inside a Team share the Team
workspace, and at Dispatcher root they follow the Dispatcher's default
workspace policy. Keep concurrent prompts in a shared directory read-only or on
clearly independent edit paths, use one agent at a time for overlapping writes,
or give each parallel writer its own git worktree with `isolation: 'worktree'`.
A worktree costs a checkout and its setup script per agent, so reserve it for
parallel edits or explicit repository targeting.

## Run Tools

- `workflow_run` accepts an inline `script`, optional `args`, and optional
  `max_concurrency`. It returns `{ run_id, description }` immediately, or
  rejects a script whose `meta` is missing or invalid without starting a run.
  Pass object and array `args` directly as JSON values; do not use
  `JSON.stringify`.
- When a run completes or fails, Dreamux pushes one `<workflow-notification>`
  with its status, duration, agent counts, and the `record.json` path whose
  `result` field holds the run's result. Read that file for the result; never
  edit it. If the result is unexpected, read the run's `journal.jsonl` before
  diagnosing: it holds one `{"kind":"result"}` line per settled agent.
- `workflow_status({ run_id })` returns an overview without results: current
  phase, agent counts per phase, failed agents with their errors,
  `journal_path`, and, once the run is terminal, `output_file` (the same
  `record.json`).
- `workflow_status({ run_id, phase })` returns `run_id`, `status`, the
  selected `phase`, and that phase's agents with `name`, status, `started_at`,
  `settled_at`, and error. `phase: null` selects unphased agents.
- `last` with an agent's `name` shows that agent's execution process, while it
  runs or after the run closed it, but not its final result. A queued agent has
  no `name` yet.
- `workflow_list` lists runs in the current caller scope with each run's
  `description`.
- `workflow_stop` stops a running `run_id` through the same close-first terminal
  pipeline used by natural completion. It returns only after every Workflow
  TeamMate is closed, the terminal journal and record agree, member locks are
  released, and terminal completion delivery has finished. A successful return
  therefore makes `workflow_status` observably terminal.

`max_concurrency` defaults to 16 and accepts only integers from 1 through 16.
Invalid values are rejected before a run is created rather than clamped. Each
run can start at most 1000 agents across its complete lifecycle.

Use `workflow_status` for an explicit progress check or recovery, not as a polling
loop. After a run, use an agent `name` from `workflow_status` with `send` when a
result needs an interactive follow-up.

## Script Entry

Dreamux accepts one script entry form. The first statement is literal metadata,
and the executable body follows it directly at top level:

```js
export const meta = {
  name: 'review-and-summarize',
  description: 'Review several areas and combine the findings',
  whenToUse: 'Use when the review targets are known before execution.',
  phases: [
    { title: 'review', detail: 'Independent review passes' },
    { title: 'summary', model: 'documentary metadata only' },
  ],
};

phase('review');
const reviews = await parallel([
  () => agent('Review the API. Return concise findings.', {
    label: 'api-review',
    phase: 'review',
  }),
  () => agent('Review the lifecycle. Return concise findings.', {
    label: 'lifecycle-review',
    phase: 'review',
  }),
]);

phase('summary');
const summary = await agent(`Combine these findings:\n${JSON.stringify(reviews)}`, {
  label: 'summary',
  phase: 'summary',
  intent: 'Technical editor',
});
return { reviews, summary };
```

Comments and whitespace may precede `meta`, but no executable statement may.
`meta` must be a recursively plain literal object. Scripts may not import
modules or export anything else, including a default entry function. Top-level
`await`, early `return`, helpers, loops, and promise chaining are supported.

Metadata requires string `name` and `description`; `description` labels the run
in `workflow_status`, `workflow_list`, and the terminal notification, so say
what this run is for. `whenToUse` is an optional string. `phases` contains objects shaped as `{ title, detail?, model? }`;
`detail` and `model` are descriptive metadata only. A phase's `model` does not
select an agent runtime or model. Unknown recursively plain literal metadata
keys are accepted and currently ignored.

`args` is the exact JSON value supplied to `workflow_run`: object, array,
string, finite number, boolean, or `null`. Omitted `args` is `undefined`.
JSON-looking strings remain strings; Dreamux does not parse them.

## Script API

`agent(prompt, opts?)` starts a fresh TeamMate and waits for its settled turn.
Options are:

- `label` and `phase` for readable progress;
- `agentType` for an agent-runtime id from `get_capabilities`;
- `intent` and `identity` for the TeamMate's task and persona;
- `schema` for a JSON Schema object handled by the selected runtime;
- `repo` for the same working directory request as `teammate.spawn`. Use
  `{ mode: 'reuse-cwd', path? }` for an existing directory or
  `{ mode: 'managed', path?, base_ref?, branch?, cleanup? }` for a worktree.
- `isolation: 'worktree'` as shorthand for `repo: { mode: 'managed' }` in both
  Team and Dispatcher workflows. Never combine `isolation` with `repo`.

A managed request without `path` uses the Dispatcher workspace at Dispatcher
root. Inside a Team it uses the Team's source repository or the repository
containing its directory. A new branch starts at `base_ref` (default `HEAD`),
resolved in the Team directory for that Team request. An existing branch
ignores `base_ref`. Supply `path` to select a specific source repository.

Dreamux waits for checkout and foreground setup before launching the agent.
`workflow_stop` cancels an in-progress checkout or foreground setup. Background
setup continues independently. The default `cleanup: 'delete-on-close'`
removes clean worktrees on run completion or stop, including ignored files
such as `.env` or build output. The branch and commits survive. Dirty or
unmerged worktrees remain and can block a later `team.dissolve`. Set
`cleanup: 'keep'` to retain an active checkout through both close and dissolve.

Read an agent's `name` from `workflow_status`, then use `status({ name })`
to find its path, branch and cleanup state. `send({ name, prompt })` reopens
the member and creates a fresh checkout if the previous one was removed.

Without `schema`, `agent()` returns final text or `null` when the turn fails.
With `schema`, Dreamux passes the schema through the runtime's native
structured-output mechanism and returns the parsed JSON value; an ordinary
failed native turn retains the existing `null` result. A runtime that cannot
provide structured output, or a runtime-reported successful schema result that
is empty or invalid JSON, rejects that `agent()` call. When directly awaited,
the rejection fails the workflow unless the script catches it.

`parallel(thunks)` accepts at most 4096 functions, starts them together, and
waits at one barrier. The size limit is checked before any thunk runs. A failed
thunk contributes `null` without discarding the other results.

`pipeline(items, ...stages)` processes each item through its stages in order while
different items can advance independently. It accepts at most 4096 items and
checks that limit before any stage runs. Every stage receives
`(previousResult, originalItem, index)`. A failed item contributes `null`
without discarding the other items or failing the workflow. Use it when every
item needs the same multi-step treatment:

```js
export const meta = {
  name: 'inspect-and-rank',
  description: 'Inspect each target, then rank the reports',
  phases: [{ title: 'inspect' }, { title: 'rank' }],
};

const reports = await pipeline(
  args.targets,
  (target, originalTarget, index) => agent(`Inspect ${target}`, {
    label: `inspect-${index}-${originalTarget}`,
    phase: 'inspect',
    schema: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        risks: { type: 'array', items: { type: 'string' } },
      },
      required: ['target', 'risks'],
      additionalProperties: false,
    },
  }),
  (report, originalTarget, index) =>
    agent(`Rank ${originalTarget}: ${JSON.stringify(report)}`, {
      label: `rank-${index}`,
      phase: 'rank',
    }),
);
log(`Processed ${reports.length} targets`);
return reports;
```

`phase(title)` records the current phase. `log(message)` records a progress line.
Scripts cannot import modules or use host process, filesystem, network, or timer
APIs. `Date.now()`, `Math.random()`, and `new Date()` without arguments are also
unavailable so orchestration stays deterministic.

## References

| Task | Load when | Reference |
| --- | --- | --- |
| Code review run | Carrying a change review (pull/merge request, git range, or working-tree diff) as one workflow run: a schema'd scope stage, angle-partitioned finders with one merged cleanup finder, three-state verification per source location, one synthesized report. | [Code review](references/code-review.md) |
| Orchestration and prompt patterns | Writing TeamMate prompts inside scripts, choosing `pipeline` versus `parallel`, and applying quality patterns: adversarial verify, judge panel, loop-until-dry, multi-modal sweep, completeness critic. | [Orchestration patterns](references/orchestration-patterns.md) |
| Ultracode orchestration techniques | Shaping a whole task as workflows: the five archetypes (understand/design/review/research/migrate), scouting before fan-out, chaining runs with the TeamLeader in the loop, worked compositions, novel harness shapes. | [Ultracode techniques](references/ultracode.md) |

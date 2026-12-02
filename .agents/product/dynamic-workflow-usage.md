# Dynamic Workflow Usage Guide (Beta)

> Applies to Dreamux 0.22.x-beta. The capability is beta: its interface is
> stable, while behavior may still receive small refinements.

Dynamic Workflow is Dreamux's deterministic multi-agent orchestration
primitive. Submit JavaScript metadata plus calls to `agent()`, `parallel()`,
`pipeline()`, `phase()`, and `log()` once; the host executes the fixed graph in
the background, records one terminal result, and notifies the caller where to
read it when the run completes or fails.

Scripts use one entry form: literal `export const meta` is the first statement,
followed by the executable body at top level. The body may use top-level
`await`, early `return`, helpers, loops, and promise chaining.
Each `agent()` call drives a fresh Dreamux TeamMate through any configured agent
runtime, including Codex and Claude Code.

---

## 1. When to Use a Workflow

| Scenario | Use Workflow | Use ordinary `spawn` / `send` |
|---|:---:|:---:|
| The coordination graph is known up front | Yes | |
| A list needs the same repeated multi-step treatment | Yes | |
| Several stages can run work concurrently | Yes | |
| The next step depends on human review of the previous result | | Yes |
| Instructions, agents, or tasks need mid-run changes | | Yes |

In short: use a Workflow for a fixed graph that benefits from concurrency and
should return one final result. Use ordinary TeamMate operations for interactive
iteration.

---

## 2. Examples

### 2.1 Review Workflow: Parallel Review, Then Summary

Three reviewers inspect a pull request independently, then one summary agent
combines the findings.

```js
export const meta = {
  name: 'pr-review',
  description: '3 reviewers parallel, then 1 summary',
  phases: [{ title: 'review' }, { title: 'summary' }],
};

phase('review');
const reviews = await parallel([
  () => agent('Review correctness and lifecycle behavior. Return concise findings.', {
    label: 'correctness',
    phase: 'review',
    intent: 'Correctness reviewer',
  }),
  () => agent('Review architecture layering and code reuse. Return concise findings.', {
    label: 'architecture',
    phase: 'review',
    intent: 'Architecture reviewer',
  }),
  () => agent('Review test coverage and contract protection. Return concise findings.', {
    label: 'testing',
    phase: 'review',
    intent: 'Test reviewer',
  }),
]);

phase('summary');
const summary = await agent(
  `Combine these findings by severity and give a final verdict:\n${JSON.stringify(reviews)}`,
  { label: 'summary', phase: 'summary', intent: 'Technical editor' },
);
return { reviews, summary };
```

Key properties:

- `parallel([...])` starts all three reviewers before waiting at one barrier.
- A failed reviewer contributes `null` without discarding the other results.
- The summary agent receives the complete result array.

### 2.2 Audit Workflow: Parallel Structured Output

Each reviewer returns structured JSON so the workflow can process findings
without parsing free-form text.

```js
export const meta = {
  name: 'code-reuse-audit',
  description: 'Audit code reuse and return structured findings',
  phases: [{ title: 'audit' }, { title: 'summary' }],
};

const FINDING_SCHEMA = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          file: { type: 'string' },
          line: { type: 'number' },
          severity: { type: 'string', enum: ['must-fix', 'optional', 'skip'] },
          summary: { type: 'string' },
          lines_saved: { type: 'number' },
        },
        required: ['file', 'severity', 'summary'],
        additionalProperties: false,
      },
    },
  },
  required: ['findings'],
  additionalProperties: false,
};

phase('audit');
const audits = await parallel([
  () => agent('Review duplicated and copied code.', {
    label: 'duplication', phase: 'audit', schema: FINDING_SCHEMA,
  }),
  () => agent('Review dead code and unused public members.', {
    label: 'dead-code', phase: 'audit', schema: FINDING_SCHEMA,
  }),
  () => agent('Review repeated logic that should share one helper.', {
    label: 'consolidation', phase: 'audit', schema: FINDING_SCHEMA,
  }),
]);

phase('summary');
const summary = await agent(
  `Combine these audits and sort by net lines removed:\n${JSON.stringify(audits)}`,
  { label: 'summary', phase: 'summary' },
);
return { audits, summary };
```

The `schema` option requests runtime-native structured output. Codex receives
`outputSchema`; Claude Code receives `--json-schema`. Dreamux parses a successful
structured result once and returns the parsed JSON value. Unsupported structured
output fails that `agent()` call loudly.

### 2.3 Fix Workflow: Locate, Implement, Verify

The phases are sequential because each prompt consumes the previous result.

```js
export const meta = {
  name: 'fix-and-verify',
  description: 'Locate, implement, and verify a fix',
  phases: [
    { title: 'locate' },
    { title: 'implement' },
    { title: 'verify' },
  ],
};

phase('locate');
const locations = await agent(
  'Locate every finding in source and return file, line, and code context.',
  { label: 'locate', phase: 'locate', intent: 'Code investigator' },
);

phase('implement');
const result = await agent(
  `Implement every accepted fix and run build plus lint.\n\nLocations:\n${locations}`,
  { label: 'implement', phase: 'implement', intent: 'Senior engineer' },
);

phase('verify');
const verification = await agent(
  'Run the focused build, lint, and tests. Report exact results and failures.',
  { label: 'verify', phase: 'verify', intent: 'CI verifier' },
);

return { locations, implementation: result, verification };
```

Each call creates an independent TeamMate. The returned object becomes the
Workflow's terminal result.

---

## 3. Script API

### 3.1 `meta` (Required)

```js
export const meta = {
  name: 'my-workflow',
  description: 'What this workflow does',
  whenToUse: 'Use when every target is known before execution.',
  phases: [
    { title: 'phase1' },
    { title: 'phase2', detail: 'Phase description', model: 'metadata only' },
  ],
};
```

`name` and `description` are required strings. `whenToUse` is an optional
string. Each `phases` entry is `{ title, detail?, model? }`. `detail` and
`model` are descriptive compatibility metadata; `model` does not select an
agent model or runtime. Unknown recursively plain literal keys on `meta` and
phase objects are accepted and currently ignored.

`workflow_run` validates metadata when the script is submitted, before a run
exists: missing or invalid metadata is rejected with its reason and creates no
run. The run record stores `name` and `description`. `description` labels the
run in `workflow_status`, `workflow_list`, and the terminal notification, so
write it to say what this run is for; `name` is stored but not projected.
Metadata is not used for permission confirmation.

Metadata must be a recursively plain literal object: no variables, calls,
interpolation, computed properties, methods, shorthand properties, or spread.
Comments and whitespace may precede `meta`, but it must be the first parsed
statement. The script may export only `meta`; default exports and named exports
are rejected.

The executable body follows metadata directly:

```js
export const meta = {
  name: 'inspect-targets',
  description: 'Inspect every requested target',
  phases: [{ title: 'inspect', detail: 'Run one inspection per target' }],
};

phase('inspect');
const reports = await pipeline(
  args.targets,
  (target, originalTarget, index) =>
    agent(`Inspect ${target}`, { label: `inspect-${index}-${originalTarget}` }),
);
return reports;
```

### 3.2 `agent(prompt, options?)`

Starts a fresh TeamMate and waits for its turn to settle.

```js
const result = await agent('Review the API contract.', {
  label: 'review-api',
  phase: 'review',
  intent: 'API contract reviewer',
  identity: 'A precise compatibility reviewer',
  agentType: 'claude-code',
  schema: { ... },
});
```

Return and failure behavior:

- Without `schema`, a successful call returns the TeamMate's final text and an
  ordinary failed turn returns `null`.
- With `schema`, Dreamux requests native structured output and returns the
  parsed JSON value. An ordinary failed native turn still returns `null`.
- Unsupported structured output, or a runtime-reported successful schema result
  that is empty or invalid JSON, rejects the `agent()` promise with a contract
  error that distinguishes empty output from invalid JSON.

A directly awaited rejection fails the Workflow unless the script catches it.
`parallel()` and `pipeline()` contain a rejected thunk or item as `null`, so the
other results remain available.

Every `agent()` call creates a new TeamMate. Calls do not reuse an existing
TeamMate because steering an in-flight turn would make result ownership
ambiguous.

### 3.3 `parallel(thunks)`

Starts all thunks together and waits at one barrier.

```js
const results = await parallel([
  () => agent('Task A', { label: 'A' }),
  () => agent('Task B', { label: 'B' }),
  () => agent('Task C', { label: 'C' }),
]);
// results preserve thunk order: [resultA, resultB, resultC]
```

- At most 4096 functions are accepted. The size check happens atomically before
  any thunk runs.
- A failed thunk contributes `null` without affecting other results.
- Total duration is approximately the duration of the slowest thunk.

### 3.4 `pipeline(items, ...stages)`

Processes each item through every stage in order while different items advance
independently.

```js
const reports = await pipeline(
  args.targets,
  (target, originalTarget, index) => agent(`Inspect ${target}`, {
    label: `inspect-${index}-${originalTarget}`,
    phase: 'inspect',
    schema: INSPECT_SCHEMA,
  }),
  (report, originalTarget, index) => agent(`Rank ${originalTarget}`, {
    label: `rank-${index}`,
    phase: 'rank',
  }),
);
```

- At most 4096 items are accepted. The size check happens atomically before any
  stage runs.
- Every stage receives `(previousResult, originalItem, index)`. For the first
  stage, `previousResult` and `originalItem` are the same value.
- If one stage fails, later stages for that item do not run and the item
  contributes `null`.

### 3.5 `phase(title)` and `log(message)`

```js
phase('review');
log('Completed 3 of 5 reviews');
```

`phase()` records the current phase; an `agent()` call without a `phase` option
is grouped under it in `workflow_status`. `log()` records the latest progress
line reported by `workflow_status`.

### 3.6 `args`

The exact `args` value supplied to `workflow_run` is available as a global.
Pass objects and arrays directly; do not call `JSON.stringify`. JSON-looking
strings stay strings:

```js
const reports = await pipeline(args.targets, ...);
return reports;
```

Accepted values are object, array, string, finite number, boolean, and `null`.
Omitted `args` is `undefined`. Non-JSON values are rejected before a durable
run is created.

---

## 4. Run and Monitor

### 4.1 Submit

```js
workflow_run({
  script: '<workflow source>',
  args: { targets: ['a.ts', 'b.ts'] },
  max_concurrency: 16,
})
// -> { run_id: 'run-abc123' }
```

`max_concurrency` is optional, defaults to 16, and accepts only integers from 1
through 16. Invalid values are rejected before a run is created; they are not
clamped.

`args` is also optional. Supply direct JSON values; do not encode an object or
array as JSON text.

For an admitted request, `workflow_run` returns `{ run_id, description }`
immediately; the receipt text reads `Started workflow run "run-…" —
"<meta.description>".` followed by the unchanged don't-poll reminder. Missing
or invalid `meta` is rejected before that, like an invalid `max_concurrency`,
and creates no run. A script that does not parse, and compilation or entry
failures after metadata, happen asynchronously and produce a durable failed run
plus its terminal notification (4.5).

### 4.2 Status

`workflow_status` answers "how is this run going" one layer at a time; each
layer is either readable at a glance or returns the parameter the next layer
takes. Use it when the user asks: the terminal notification arrives without
polling.

| Layer | Call | Returns |
|---|---|---|
| 0 | `workflow_list()` | Each run's `run_id`, `description`, `status`, `phase`, `created_at` |
| 1 | `workflow_status({ run_id })` | The run overview, per-phase counts, failed agents |
| 2 | `workflow_status({ run_id, phase })` | One phase's agents |
| 3 | `last({ name })` | One agent's execution process |

```js
workflow_status({ run_id: 'run-abc123' })
```

The overview carries `run_id`, `status`, `description`, the current `phase`,
the latest `log()` line as `last_log`, `error`, `created_at`, `updated_at`,
`ended_at`, `journal_path` (the run's phase/log timeline plus one result line
per settled agent), and, once the run is
terminal, `output_file`: the run's `record.json`, whose `result` field holds
the terminal result. It adds:

- `phases`: `{ phase, total, queued, running, completed, failed, stopped }` per
  phase, in first-seen order; the counts add up to the run's agent total. An
  agent belongs to its `phase` option, or else to the phase current when it
  was started; agents with neither form the `phase: null` row.
- `failed_agents`: `{ index, name, phase, error }` for every failed agent, so
  "did anything fail" needs no further call.

```js
workflow_status({ run_id: 'run-abc123', phase: 'review' })
workflow_status({ run_id: 'run-abc123', phase: null })
```

Passing `phase` returns only `run_id`, `status`, the selected `phase`, and
`agents`, one row per agent in that phase: `{ index, name, label, status,
started_at, settled_at, error }`. `started_at` is when the agent began running, not when it was
queued for a concurrency slot, so a long-running agent is distinguishable from
one still waiting; it is `null` until then. An explicit `phase: null` selects
the unphased agents, an omitted `phase` returns the overview, and an unknown
phase returns an empty `agents` list.

Neither layer carries result payloads. For one agent's execution process, call
the owner `last` tool with the agent's `name` from layer 2; it reads the
agent's recent activity while it runs and after the run closed it, without
starting it. `last` shows the process, not the agent's final result; the run's
result is read from `output_file` once the run is terminal. An agent row has
no `name` until its TeamMate is created: a `queued` row is still waiting for a
concurrency slot, while a `failed` or `stopped` row without a name was never
created and carries only its `error`.

### 4.3 List

```js
workflow_list()
```

Lists runs in the current dispatcher or TeamLeader caller scope. Each row
carries `run_id`, the script's `description`, `status`, the current `phase`, and
`created_at`.

### 4.4 Stop

```js
workflow_stop({ run_id: 'run-abc123' })
```

Requests the stopped outcome and resolves only after the run is durably
terminal: in-flight agent turns settle, the terminal fact is persisted, its
delivery has settled (a run that ends as `stopped` pushes no notification), and
the returned status is already final
(`/packages/dreamux/src/service/workflow-service/run.ts`).

### 4.5 Terminal Notification

When a run completes or fails, Dreamux pushes one notification into the agent
that started it. A run stopped by `workflow_stop`, Team dissolve, or host stop
pushes nothing. The notification states how the run went and where to look; it
does not inline the result:

```
This is an automated notification from Dreamux, not a message from the user.

<workflow-notification>
<task-id>run-…</task-id>
<status>completed in 24m — 4 agents: 3 completed, 1 failed, 0 stopped</status>
<summary>Dynamic workflow "<meta.description>" completed</summary>
<output-file>…/workflow/run-…/record.json</output-file>
<diagnostics>record.json also holds each agent's status, result and error. If the result is unexpected, read the journal before diagnosing — its phase/log timeline and one {"kind":"result"} line per settled agent: …/journal.jsonl</diagnostics>
</workflow-notification>
```

- `<status>` names the terminal status, the run's duration from creation to
  end (seconds under a minute, else rounded minutes), and the agent counts,
  which add up to the run's total. A run error is appended as ` — <error>`:
  its first line, at most 300 characters, marked `… (full error in
  record.json)` when cut.
- `<summary>` names the script's `meta.description`, or the run id when the
  record has none.
- `<output-file>` is the run's `record.json`; its `result` field holds the
  terminal result, and `workflow_status` returns the same path as
  `output_file`. The file is server-owned: read it, never edit it.
- `<diagnostics>` names the run's `journal.jsonl`: its phase/log timeline
  plus one `{"kind":"result"}` line per settled agent. Read it before
  diagnosing an unexpected or empty result.

The Feishu COT card summarizes this input as `WORKFLOW FINISHED` and does not
show the body.

---

## 5. Constraints

### 5.1 Sandbox

Workflow scripts cannot:

- import or require modules;
- access the filesystem, network, process, or timers;
- call `Date.now()`, `Math.random()`, or `new Date()` without arguments.

Scripts may use the Workflow functions, `args`, and standard JavaScript
intrinsics such as `JSON`, `Array`, `Object`, and `Promise`.

### 5.2 Concurrent Writes

Workflow agents inside one Team share the Team workspace. Concurrent writes can
conflict. Keep concurrent agents read-only, assign disjoint write paths, or use
one agent for overlapping edits.

### 5.3 Exact Limits

- Each run can start at most **1000 agents** across its complete lifecycle.
- Each `parallel()` call accepts at most **4096 functions**.
- Each `pipeline()` call accepts at most **4096 items**.
- `max_concurrency` defaults to **16** and accepts only integers from **1
  through 16**.
- An individual turn timeout is controlled by the selected runtime.

The bundled `dynamic-workflow` skill
(`/packages/dreamux/skills/shared/dynamic-workflow/SKILL.md`) is the owner of
these user-facing numbers; this page restates them for operators and must follow
the skill when they change. The
[current architecture](/.agents/domains/current-architecture.md#dynamic-workflows)
describes where they are enforced without duplicating the values.

### 5.4 Structured Output Support

| Runtime | Native mechanism | Scope |
|---|---|---|
| Codex | `turn/start.outputSchema` | Per turn |
| Claude Code | `--json-schema` | Per spawned session |
| Antigravity | `--json-schema` (resident `stream-json`, root `"type": "object"`) | Per spawned session |

Unsupported `schema` fails that `agent()` call loudly. Dreamux does not emulate
schema validation in prompts or silently degrade to free-form text. A built-in
runtime reports a completed schema turn only after its native mechanism produces
structured output. Dreamux then parses the JSON text once. Empty output and
invalid JSON after reported success are distinct agent contract errors, never a
successful `null`.

---

## 6. Pattern Reference

| Need | Pattern |
|---|---|
| Independent tasks followed by a summary | `parallel([...])` plus one summary agent |
| Repeated multi-stage list processing | `pipeline(items, stage1, stage2, ...)` |
| Sequential dependency chain | Consecutive `await agent(...)` calls |
| Structured results | Pass `schema` to `agent()` |
| Partial-failure containment | Use `parallel()` or `pipeline()` |
| Visible progress | Use `label`, `phase`, and `log()` |

---

## 7. Workflow Versus Ordinary TeamMate Operations

| Dimension | Workflow | `spawn` / `send` |
|---|---|---|
| Orchestration | One deterministic submission | Interactive steps |
| Concurrency | Native `parallel()` / `pipeline()` | Managed by the caller |
| Result | One terminal return value | One result per turn |
| Partial failure | Failed items become `null` in helpers | Handled by the caller |
| Best fit | Fixed batch coordination | Iterative decisions and steering |

## Implementation Sources

- `/packages/dreamux/src/service/workflow-service/`
- `/packages/dreamux/src/service/teammate-collection/mcp-delegate.ts`
- `/packages/dreamux/skills/shared/dynamic-workflow/SKILL.md`

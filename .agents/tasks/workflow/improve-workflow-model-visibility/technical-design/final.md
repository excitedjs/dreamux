# Final solution

Re-implements #406's terminal notification on current `next` and reshapes
`workflow_status` into layered disclosure for when the user asks how a run is
going.
Pull only: no new mechanism, no change to the don't-poll reminder.

## 1. Terminal notification states facts, not the result

Owner: `service/workflow-service/run.ts` builds the fact;
`service/agent/completion-renderer.ts` renders it.

`WorkflowCompletionFact` stops carrying `result` (it moves to
`TeammateCompletionFact` only) and carries instead:

- `description: string | null` — the script's `meta.description`;
- `error: string | null`;
- `agents: { total, completed, failed, stopped }` — at a terminal every call has
  settled (`run.ts` completes every unsettled call as `stopped` before the
  terminal candidate is built), so the three counts add up to `total`;
- `recordPath`, `journalPath` — from the existing `paths.ts` builders.

Rendered body (the Workflow branch no longer goes through the inline/spill
pipeline; TeamMate pushes are unchanged):

```
This is an automated notification from Dreamux, not a message from the user.

<workflow-notification>
<task-id>run-…</task-id>
<status>completed in 24m — 4 agents: 3 completed, 1 failed, 0 stopped</status>
<summary>Dynamic workflow "<meta.description>" completed</summary>
<output-file>…/workflow/run-…/record.json</output-file>
<diagnostics>record.json also holds each agent's status, result and error. If the result is unexpected, read the journal before diagnosing — its phase/log timeline and one result line per settled agent: …/journal.jsonl</diagnostics>
</workflow-notification>
```

A non-null run error is appended to `<status>` (` — <error>`): its first
line, at most 300 characters, marked `… (full error in record.json)` when cut
(review adjudication below). The duration is
the record's `ended_at - created_at`, rendered in whole minutes (seconds below
one minute). A record without a description renders the run id in `<summary>`.
The result itself is not inlined (operator, 2026-12-01: "结果我倾向于不内联，内联确实没用").

**Deviation from #406:** `<output-file>` names the run's existing `record.json`
(its `result` field) instead of a new `output.json`. #406 added a new persisted
file and had to write it on every terminal including startup recovery; the
record already holds the result with the run's lifetime, so no new file, write
path or recovery hook is needed. Cost: `record.json` becomes a documented
read-only result location for the model; the maintenance reference is updated
to say so.

## 2. The record carries the script's own words

Owner: `script-compiler.ts`, `workflow-service/index.ts`, `store.ts`, `types.ts`.

- `script-compiler.ts` exports `readWorkflowMeta(source): { name, description }`
  reusing the existing parse + `validateWorkflowMeta` (which now returns the
  pair), so submission and compilation accept exactly the same metadata.
- `WorkflowService.run` calls it inside the existing caller-mistake preamble
  and stores `name` / `description` on the record.
- `store.ts` reads both with the existing `optionalNullableStringField`, so a
  record written before this change loads with both null. Not `BREAKING:`.

**User-visible consequence:** a script whose `meta` is missing or invalid is
rejected by `workflow_run` itself, as a caller mistake, instead of producing a
durable failed run and a failure push. Compile and entry errors after metadata
stay asynchronous as today.

**`workflow_run` receipt.** The text receipt names the run's description when
it has one — `Started workflow run "run-…" — "<description>".` — followed by
the unchanged `WORKFLOW_RUN_SUCCESS_REMINDER`. `WorkflowRunAccepted` gains
`description: string | null`, so the MCP structured result and the
`workflow.run` Command output schema (closed `objectSchema`) both add it.

## 3. `workflow_status` discloses a run one layer at a time

Owner: `service/workflow-service/mcp.ts` (descriptor, request reader,
projection, output schema). Operator direction (quoted in the requirement):
let the model expand detail layer by layer; each layer returns either a
glanceable state or the parameter the next layer needs.

| Layer | Call | Returns |
| --- | --- | --- |
| 0 | `workflow_list` | per run: `run_id`, `description`, `status`, `phase`, `created_at` |
| 1 | `workflow_status({run_id})` | overview (below) — no result payloads |
| 2 | `workflow_status({run_id, phase})` | the agents of one phase, no result payloads |
| 3 | owner `last({name})` | one agent's execution process |

**Layer 1 — overview.** `run_id`, `status`, `description`, `phase` (current),
`last_log`, `error`, `created_at`, `updated_at`, `ended_at`, `journal_path`,
`output_file` (only once the run is terminal: the `record.json` path, same file
as the push's `<output-file>`), and:

- `phases`: `[{ phase, total, queued, running, completed, failed, stopped }]`
  in first-seen order. `phase` is the exact value layer 2 takes. Agents started
  while no `phase()` was active and without an explicit `phase` option form one
  group with `phase: null`.
- `failed_agents`: `[{ index, name, phase, error }]` — errors are short, so
  "did anything fail" is answered without another call.

The run-level `result` and every per-agent `result` leave the projection. The
run result is read from `output_file` once terminal; while a run is live, each
settled agent's result is already a `{"kind":"result", index, …}` line in the
journal at `journal_path`, and the tool description says so.

**Layer 2 — one phase.** `run_id`, `status`, the selected `phase` (echoed, so
it is never mistaken for the run's current phase), and `agents`:
`[{ index, name, label, status, started_at, settled_at, error }]`
for agents whose `phase` equals the argument. `phase: null` selects the
unphased group (explicit `null` is distinct from an omitted `phase`, which
means layer 1). An unknown phase returns an empty `agents` list.

**Layer 3 — `last`, for the execution process only.** A Workflow agent is a
TeamMate in the caller's collection; its `name` from layer 2 is `last`'s
argument, for running and closed agents alike (`last` reads the stored
identity's transcript without starting or resuming the agent). `last` shows the
agent's process, not its final result: on Claude Code a schema-bound result is
a StructuredOutput tool input, which the activity reader deliberately does not
surface. Per the operator, per-agent final results are not retrieved through
this ladder; the run's result is read from `output_file` once terminal. An
agent with no `name` is either still queued or was never created and has only
an `error`, already shown
above.

**`started_at`.** The record's per-agent `created_at` is the *queue* time
(`run.ts` creates every call `queued` and marks it `running` only after a
concurrency slot is acquired), so it cannot tell a stuck agent from a new one.
The agent record gains an optional `started_at`, set where `executeAgent`
marks the call `running`; earlier records read it as null.

This replaces the projection #480 slimmed (which kept per-agent results
inline): the run result and agent results move out, while timing, per-phase
counts and the failure list move in.

The `workflow_status` description states the layering and names `last` for
layer 3. `WORKFLOW_RUN_SUCCESS_REMINDER` (don't poll unless the user asks) is
unchanged.

The Command surface (`requests.ts` `workflowRunResult`, `workflow.status` /
`workflow.list`, open `OBJECT` output) keeps projecting the full record field by
field, typed as `WorkflowRunRecord`; the new record fields (`name`,
`description`, agent `started_at`) are added there, and the type makes a missed
field a compile error.

## 3a. Native-workflow parity: what was absorbed and what was not

After the same plan ran as a Dreamux workflow and as a native Claude Code
Workflow, the operator asked to absorb the native surface's advantages, then
narrowed it: "我之前提的“全部吸纳”只是口语化表达，如果为了达成所谓的“全部吸纳”，引入了 agent 使用 workflow 链路上非必须的，可能导致架构复杂度提升的点位，这部分就应该好好商榷，是拿掉更好，还是做架构重构更好".

Absorbed (projection over existing data): description echoed in the
`workflow_run` receipt; run duration in the push; "read the journal before
diagnosing" in `<diagnostics>`; the journal named as the mid-run source of
settled agents' results.

Not absorbed, and why:

- Per-agent last tool summary and token usage — both exist only on live
  runtime events (`tool.call`, `token.usage`) that today feed the Channel
  display; carrying them would add an activity subscription on locked
  TeamMates plus either per-tool-call record writes or a live overlay on the
  committed snapshot. If wanted later, their home is the agent layer (`last` /
  teammate `status`) for every TeamMate, not `WorkflowRun`.
- An on-demand cold activity read inside layer 2 — folds layer 3 into layer 2
  and costs a transcript read per running agent.
- Persisting the submitted script (`script.js`) — the native surface keeps it
  for edit-and-resume; Dreamux has no resume, and a caller that wants to edit
  and resubmit already writes its own file and passes `scriptPath`.
- Resume — wanted, but not in this task (operator: "续跑要做的。只是不在本次做").
  When resume lands, persisting the submitted script becomes its concern.
- Result preview in layer 2, `empty` counts, inlined (even truncated) results
  in the push — reverse this task's "no result payloads" rule; `empty` repeats
  the dropped `has_result` defect (a valid JSON `null` result is not missing).
  The existing completion inline budget (32,000 chars) would not have bounded
  the 14,000-char push that motivated #406.
- `agent_runtime`, `queued_at`, `tool_calls`, skip counts — already held by
  the TeamMate record, a second name for `created_at`, dropped by the operator
  ("tool_calls 有必要吗 ？好做可以做，不好做可以省掉。"), or no Dreamux skip
  operation, respectively.

## 4. Docs and records in the same change

- `.agents/product/README.md`: catalog entry for the Workflow push shape.
- `.agents/product/dynamic-workflow-usage.md` and
  `packages/dreamux/skills/shared/dynamic-workflow/SKILL.md`: notification,
  meta-at-submission, layered `workflow_status`, `last` for layer 3.
- `.agents/domains/model-facing-writing.md`: the Workflow push shape and the
  layered `workflow_status`.
- `dreamux-maintenance/references/service-lifecycle.md`: `record.json` gains
  `name` / `description` and agent `started_at`; the push names `record.json` as the result location.
- One `rush change` minor note for `@excitedjs/dreamux` (no `BREAKING:`).
- Close #406 with a link to the new PR, after operator approval.

## Operator-ruled decisions (four-question card, 2026-12-01; all recommended options chosen)

1. Agent counts include `stopped` so they sum to the total.
2. Invalid `meta` is rejected at `workflow_run` (consequence of storing the
   description on the record from creation).
3. `<output-file>` points at `record.json`, not a new `output.json`.
4. `description` is projected in `workflow_status` and `workflow_list`; `name`
   is stored but not projected. (This reverses the chat recommendation not to
   project either: `workflow_list` rows otherwise carry nothing that says what
   a run is for.)
5. Layered disclosure (chat, 2026-12-01): layer 3 is the owner `last` tool
   ("workflow_status(run_id, agent) 是不是可以用 teammate.last 代替？");
   a terminal run's status carries a path to the final result ("整体的 result
   如果完成了，就在 status 里加一个 reportPath" / "或者你随便起个名，指向最终报告地址就行了"
   — named `output_file`); grouping of unphased agents left to the TeamLeader
   ("2 的话，你定吧") — `phase: null` group.
6. After implementation-time verification showed `last` cannot show a
   Claude Code schema-bound result: "last 这个你可以先绕过，就认为不拿 最终 result，先只看执行过程。"
   — layer 3 stays `last`, for the process only.
7. Syntax errors keep the asynchronous failed-run path; only missing/invalid
   `meta` is refused at submission (TeamLeader's narrow reading of ruling 2,
   reported to the operator).

## Verification plan

- Unit: renderer output for completed/failed (with error)/null-description;
  counts sum; Workflow push contains no result.
- `workflow-service.test.ts`: record stores name/description; invalid meta
  rejected synchronously; legacy record without the fields loads; `started_at`
  set on the running transition.
- Workflow MCP projection: layer 1 has no result payloads, per-phase counts sum
  to the agent total, failed list matches, `output_file` only when terminal;
  layer 2 filters by phase including `phase: null`; both validate against the
  declared output schema; list rows carry description.
- `last` on a Workflow agent name returns its records, including after the run
  closed it.
- Update the tests on `next` that quote the old Workflow body or the status
  projection — `completion-renderer`, `admission-owner`,
  `mcp-result-projections`, `mcp-public-failures`,
  `teammate-dissolve-members`, `workflow-service` — keeping each one's
  load-bearing assertion (e.g. the `workflow_completion` notice) unchanged.
- build, lint, test, `typecheck:tests`, `node .agents/scripts/check.mjs`.

## Pre-review adjudication (workflow review seat)

- Accepted: drop `has_result` — it duplicated `status === 'completed'` and
  misreported a legitimate JSON `null` structured result as missing.
- Accepted: docs say a queued agent has no `name` yet.
- Declined: a separate meta-only parse to keep `description` on a run whose
  body has a syntax error — a second parse path for a run that fails at once;
  its push falls back to the run id and its error names the cause.
- Declined: escaping dynamic values inside the notification tags — no
  realistic description or error closes a tag.

## Review adjudication (external Devbox review of PR #504)

Devbox approved with three non-blocking findings; the operator ruled each on a
card (2026-12-02), every answer the recommended option:

- Empty-string `meta.name` / `meta.description` pass validation and render as
  `""` — "不改（推荐）": not changed; no real script declares an empty
  description, so a rule against it would defend no named scenario.
- The run error is the only unbounded field in the push, which no longer
  passes through the 32,000-character completion spill (a script can throw
  `JSON.stringify(results)`) — "截断并指向文件（推荐）": `<status>` carries the
  error's first line, at most 300 characters, marked
  `… (full error in record.json)` when cut.
- `readWorkflowMeta` and `compileWorkflowScript` repeated the meta-export
  lookup and validation — "合并（推荐）": one module-local `readMetaExport`,
  no behavior change.

## Human-visible effect

None. The Feishu COT card summarizes a Workflow callback as the label
`WORKFLOW FINISHED` and does not show the body
(`feishu-channel/src/cot/card.ts`; product catalog "Automated input is
summarized on the COT card"), so removing the result from the body changes no
card.

## Known limitations

- The model can only read `record.json` / `journal.jsonl` when its runtime may
  read the Dreamux state directory; the completion spill already relies on the
  same.
- Per-agent final results are not reachable through `workflow_status`; the run
  result (via `output_file`) is the sanctioned result surface.

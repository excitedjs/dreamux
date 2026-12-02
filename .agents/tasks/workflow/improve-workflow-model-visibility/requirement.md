# Requirement

## Initial request

- The operator asked to follow up the stale
  [PR #406](https://github.com/excitedjs/dreamux/pull/406) ("Report a finished
  Workflow run as tagged facts, not an inlined result") and to understand what
  it set out to do. #406 conflicts with `next` (the completion renderer, the
  Workflow MCP projection and completion delivery have all been reworked since,
  notably by #480, #484 and #485) and cannot be rebased as is.

## Confirmed operator decisions

Quoted verbatim (2026-12-01, bound collaboration-space chat):

- On reshaping only the terminal notification: "只是整理一下返回值我觉得其实意义不大"
  ("only tidying up the return value is of little value on its own").
- On whose visibility to improve: "不，只提高模型可见性就可以了，现在还不需要提高人的可见性"
  ("no, improving the model's visibility is enough; the human's visibility does
  not need improving yet").
- On relaxing the don't-poll reminder: "不需要，一般只有我问的时候，模型才去看 status 就够了。"
  ("not needed; it is enough that the model looks at status only when I ask").
- On scope: "我觉得可以和 406 一起做。" ("I think it can be done together with
  #406").
- On `workflow_status` length (answered on the approval card instead of
  approving): "workflow_status 现在特别容易超长，这个有什么好办法吗？可以根据阶段筛选？"
- On the shape of the fix: "能够让模型一层一层展开详情，我觉得就够了。…现在无非就这么几个诉求：
  1. 看下当前执行的怎么样了（第几个阶段，完成了几个，还剩几个）
  2. 有没有报错（部分 agent 不稳定，可能会报错）
  3. 当前执行的阶段（跑到什么程度了，都拿到了哪些东西，哪些还没做）
  一层一层展开，就是符合渐进式披露，尽量一个工具只返回下一层工具查询用的参数，或者扫一眼就知道现在是啥状态即可"
- On the agent layer: "workflow_status(run_id, agent) 是不是可以用 teammate.last 代替？"
  (TeamLeader agreed; `last` is layer 3).
- On the run result: "整体的 result 如果完成了，就在 status 里加一个 reportPath" /
  "或者你随便起个名，指向最终报告地址就行了。" (named `output_file`).
- On unphased agents: "2 的话，你定吧，你觉得怎么符合你的直觉你就怎么设计吧。"
- On layer 3 after `last` proved unable to show a Claude Code schema-bound
  result: "last 这个你可以先绕过，就认为不拿 最终 result，先只看执行过程。"
- On native parity: "我觉得你至少要把原生所有的优势都吸纳过来。" then narrowed:
  "我之前提的“全部吸纳”只是口语化表达，如果为了达成所谓的“全部吸纳”，引入了 agent 使用 workflow 链路上非必须的，可能导致架构复杂度提升的点位，这部分就应该好好商榷，是拿掉更好，还是做架构重构更好".
  Outcome in the final solution, section 3a.
- On tool call counts: "tool_calls 有必要吗 ？好做可以做，不好做可以省掉。" (dropped).
- On inlining the result: "结果我倾向于不内联，内联确实没用".
- On resume: "续跑要做的。只是不在本次做" (follow-up task).
- On delivery method: "你这个需求就可以用 dreamux 的 workflow 来开发，顺道就可以发现使用过程中的其他坑点。"

## Confirmed current behavior (source on `next` after #499 merged)

- `workflow_run` returns only `{ run_id }` plus `WORKFLOW_RUN_SUCCESS_REMINDER`,
  which tells the model not to call `workflow_status` or other read tools unless
  the user asks (`service/mcp/dispatch-reminders.ts`).
- `workflow_status` projects `run_id, status, phase, last_log, result, error,
  created_at, updated_at, ended_at` and, per agent, `index, name, label, status,
  phase, result, error` (`service/workflow-service/mcp.ts`). No per-agent time
  is projected, and the record has none that says when an agent started
  running: its `created_at` is the queue time (calls are created `queued` and
  marked `running` only after a concurrency slot is acquired). An agent stuck
  for forty minutes and one that just started both read `running`.
- `last_log` keeps only the latest `log()` line. The full phase/log timeline is
  in the run's `journal.jsonl`, whose path is never given to the model.
- `workflow_list` rows carry `run_id, status, phase, created_at`; nothing names
  what a run is for.
- A Workflow agent is a locked TeamMate created through the same collection
  `createFreshEntity` path as an ordinary member (the `ordinary` flag only
  selects its MCP catalog and owner reporting), in the same collection the
  owner MCP scope reads (`DispatcherService.teammates` / `TeamService.teammates`
  are the collection handed to `WorkflowService`), and `TeammateCollection.last`
  has no lock filter — so by source the owner `last` tool can read a Workflow
  agent's live activity. Not yet exercised by a test or a live run. No tool
  description or skill says so.
- The terminal push (`run.ts` → `service/agent/completion-renderer.ts`) inlines
  `JSON.stringify({run_id, status, result, error, agents:[{index,name}]})`, or
  spills it to the completion cache when over the inline budget. It carries no
  per-agent status, error or counts and no path to the record or journal.
- The script's `meta.name` / `meta.description` are validated in the runner
  child and not persisted.

## Desired outcome

When the user asks the model how a Workflow run is going, `workflow_status`
answers in layers — overview (phase, counts done/remaining, failures), then one
phase's agents, then one agent through `last` — each short enough to read at a
glance; when a run ends, the push tells
the model how it went and where to look, without inlining the result.

## Scope

- Terminal notification for Workflow runs (#406's design, re-done on `next`).
- `workflow_status` reshaped into layered disclosure; `workflow_list` rows
  gain `description`.
- The run record gains the script's declared `name` / `description`.
- Matching docs: product catalog, dynamic-workflow usage guide and bundled
  skill, maintenance reference, change note.

## Non-goals

- Any human-facing progress surface (operator ruling above).
- Changing `WORKFLOW_RUN_SUCCESS_REMINDER` or the don't-poll rule (operator
  ruling above).
- Mid-run pushes to the caller.
- Workflow resume, per-agent tool summaries and token usage (see final
  solution section 3a).
- TeamMate completion pushes.
- Truncating results (results leave the status projection instead).

## Acceptance criteria

1. A terminal Workflow push contains no run result; it states run id, terminal
   status, run duration, agent counts that add up to the total, the error when
   present, the script's description, the path holding the result, and the
   journal path with the read-it-first diagnostic hint. The `workflow_run`
   receipt names the run's description.
2. `workflow_status({run_id})` carries no result payloads; it returns the run
   header (incl. description, journal path, and `output_file` once terminal),
   per-phase counts that sum to the agent total, and the failed agents with
   their errors.
3. `workflow_status({run_id, phase})` returns `run_id`, `status`, the selected
   phase, and that phase's agents with status,
   `started_at` (began running, not queued), `settled_at` and error;
   `phase: null` selects unphased agents.
4. The `workflow_status` description directs the model to `last` on an agent's
   name for its execution process, and `last` works on Workflow agents while
   running and after the run closed them.
5. `workflow_list` rows carry the run's description.
6. A record written before this change still loads (`name` / `description`
   read as null) and renders a push that falls back to the run id.
7. build, lint, test and `typecheck:tests` green; `node .agents/scripts/check.mjs` OK.

## Decisions and unknowns

- Design decisions ruled by the operator on a four-question card
  (2026-12-01), each answered with the recommended option:
  1. Output file → "record.json（推荐）": the push names `record.json`.
  2. Meta validation → "提交时直接拒绝（推荐）": invalid `meta` is rejected
     by `workflow_run`.
  3. Agent counts → "加 stopped（推荐）": counts include `stopped`.
  4. Description → "两个都出现（推荐）": projected in `workflow_status` and
     `workflow_list`; `name` stored, not projected.
- Blocking unknowns: none.

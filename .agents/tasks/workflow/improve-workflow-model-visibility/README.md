# Improve model visibility into Workflow runs

## Current state

- Goal: Let the calling model learn how a Workflow run is going and how it ended from workflow_status and the terminal notification, without inlining the run's result into the caller's context
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/workflow/improve-workflow-model-visibility/requirement.md)
- Final solution: [Final solution](/.agents/tasks/workflow/improve-workflow-model-visibility/technical-design/final.md)
- Solution review Issue: Not created.
- Blockers: None.
- Verification: [Verification](/.agents/tasks/workflow/improve-workflow-model-visibility/verification.md)
- Next action: Obtain the external Devbox review on #504, wait for CI, then the merge card.
- Follow-ups: Workflow resume (operator: wanted, not in this task); per-agent tool summary and token usage, if wanted, belong to the agent layer (`last` / teammate `status`).
- Related tasks: supersedes [PR #406](https://github.com/excitedjs/dreamux/pull/406) (no task record); revisits the Workflow status projection slimmed by [simplify-mcp-results](/.agents/tasks/mcp/simplify-mcp-results/README.md).

## Development approval

- Status: Granted on 2026-12-01.
- Approved implementation boundary: the
  [final solution](/.agents/tasks/workflow/improve-workflow-model-visibility/technical-design/final.md)
  as written — Workflow terminal notification (tagged facts, `record.json` as
  `<output-file>`), record `name` / `description` and agent `started_at`, meta
  rejected at `workflow_run`, layered `workflow_status` (overview / one phase /
  `last` for one agent, `output_file` once terminal, no result payloads),
  `workflow_list` `description`, the Command projection, tests, docs listed in
  the solution, and one minor change note. Out of scope: human-facing progress,
  mid-run pushes, the don't-poll reminder, TeamMate completion pushes.
- Approval evidence: the operator ruled four design points on a question card
  (2026-12-01, recommended options); a first approval card was answered with
  the `workflow_status` length question, leading to the layered design; the
  second card was approved (2026-12-01, "批准，进入开发") and implemented
  through a Dreamux workflow run. The native-parity round then changed the
  solution materially (section 3a of the final solution); one approval card
  for it was declined pending a clearer playback, and after the full solution
  was restated in chat the operator approved the renewed card
  (2026-12-02, "批准，进入开发"). The approved boundary is the final solution
  as now written, including section 3a.
- Review: external Devbox review, per the channel's dev-workflow ruling.
  Devbox approved PR #504 with three non-blocking findings; the operator ruled
  them on a card (2026-12-02): empty meta strings not changed, the run error
  in the push capped to its first line (300 characters), the duplicated meta
  lookup merged. See the final solution's review adjudication.

## Delivery

- Pull request: [#504](https://github.com/excitedjs/dreamux/pull/504).
- Knowledge closeout: Done. Updated the product catalog, the dynamic-workflow
  usage guide and bundled skill, `model-facing-writing.md`,
  `state-config-and-files.md` (record `name` / `description` / agent
  `started_at`), the maintenance service-lifecycle reference, and one minor
  change note.

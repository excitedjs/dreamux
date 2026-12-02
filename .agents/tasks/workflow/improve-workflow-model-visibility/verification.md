# Verification

## Gates

Run by the TeamLeader on the complete worktree, from the repository root
through `node common/scripts/install-run-rush.js`, after the renewed approval
(2026-12-02) and the rebase onto `next`, and again in full after the review
fixes (run error cap, merged meta lookup). In that round one `test` run failed
in `agent-runtime-antigravity` (`tmux-runtime.test.ts`, a tmux timing case in
a package this change does not touch) and passed on rerun; CI's first Windows
run likewise failed once in `dreamux-utils` `supervised-child.test.ts` and
passed on rerun.

| Gate | Result |
|---|---|
| `build` | SUCCESS |
| `lint` | SUCCESS 11 (rerun after the fixture fix) |
| `typecheck:tests` | SUCCESS 10, NO OP 1 (after the fixture fix below) |
| `test` | SUCCESS 9, SUCCESS WITH WARNINGS 1, NO OP 1 — no failing test; the warnings are expected stderr of negative-path cases |
| `node .agents/scripts/check.mjs` | Task records OK, KB OK |
| `git diff --check` | clean |

The first `typecheck:tests` run failed on three test fixtures still written
against the old types (`admission-owner` without `durationMs`;
`team-create-reminder` and `team-leader-tools-admission` returning a receipt
without `description`). They were updated to the new contract; the
`team-create-reminder` case keeps its load-bearing assertion — the
`workflow_run` receipt carries the don't-poll reminder — and only its
structured payload gains `description: null`.

## Acceptance criteria

| Criterion | Evidence |
|---|---|
| 1. Terminal push states run id, status, duration, counts, error, description, `record.json`, journal with the read-it-first hint; no result. Receipt names the description | `completion-renderer.test.ts` (workflow facts, duration formatting, no spill file); `workflow-service.test.ts` (terminal fact carries `durationMs`, counts for every terminal agent, diagnostics text); `admission-owner.test.ts` (`workflow_completion` notice and summary); `mcp-result-projections.test.ts` (receipt keeps `run_id`, description and reminder) |
| 2. Overview without results; header with description, `journal_path`, `output_file` once terminal; phase counts sum to total; failed agents | `workflow-status-layers.test.ts`: run header and failed agents, phase counts sum, `output_file` only once ended; `mcp-result-projections.test.ts` overview projection |
| 3. Phase layer returns `run_id`, `status`, selected phase and agents with `started_at`, `settled_at`, error; `phase: null` selects unphased | `workflow-status-layers.test.ts`: one phase's agents, explicit null vs omitted, unknown phase, output schema for both layers, real MCP transport; `workflow-service.test.ts`: `started_at` set when a queued agent starts |
| 4. Description directs to `last`; `last` reads a Workflow agent while running and after close | `workflow-status-layers.test.ts`: locked Workflow TeamMate read by name while it runs and after the run closed it, without starting it |
| 5. `workflow_list` rows carry description | `workflow-status-layers.test.ts` list row case; `mcp-result-projections.test.ts` list rows |
| 6. Legacy records load with null and the push falls back to the run id | `workflow-status-layers.test.ts`: record without description, agent without `started_at`; `completion-renderer.test.ts` null-description summary |
| Meta rejected at submission | `workflow-service.test.ts`: invalid metadata rejected at submission; syntax error still accepted and ends as a durable failed run |
| Review fix: run error in the push capped to its first line, 300 characters | `completion-renderer.test.ts`: multi-line, over-long and short one-line errors |
| Review fix: merged meta lookup keeps behavior | `workflow-service.test.ts` invalid-metadata cases; `workflow-runner.test.ts` compile cases |
| 7. Gates | Table above |

## Not covered

- No live end-to-end Workflow run against a real agent runtime after the
  final increments; the projections and push are covered by unit and MCP
  transport tests. The earlier implementation itself was produced through a
  real Dreamux Workflow run, which exercised the pre-increment surfaces.

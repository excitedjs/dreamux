export const meta = {
  name: 'improve-workflow-model-visibility',
  description: 'Implement layered workflow_status and the tagged Workflow terminal notification, then verify and review',
  phases: [
    { title: 'implement', detail: 'Three agents on disjoint files' },
    { title: 'verify', detail: 'Full repository gates, minimal fixes' },
    { title: 'review', detail: 'Independent review against the approved solution' },
  ],
};

const ws = args.workspace;
const task = `${ws}/.agents/tasks/workflow/improve-workflow-model-visibility`;

const common = `
You are working in the dreamux monorepo at ${ws} (a git worktree shared with other agents working in parallel).
Read these first; they are the approved, authoritative scope:
- ${task}/requirement.md
- ${task}/technical-design/final.md
The repository CLAUDE.md / AGENTS.md rules apply (async IO only in package src, English code comments, no defensive code without a named scenario, do not weaken load-bearing tests).

Already done by the TeamLeader (do not redo, build on it):
- workflow-service/types.ts: WorkflowRunRecord gained name/description (string|null); WorkflowAgentRecord gained started_at (number|null).
- workflow-service/store.ts: parses name/description/started_at as optional nullable (legacy records load as null).
- workflow-service/script-compiler.ts: exports readWorkflowMeta(source): WorkflowMeta | null (null when the script does not parse; throws on missing/invalid meta); validateWorkflowMeta now returns {name, description}.
- workflow-service/index.ts: WorkflowService.run reads meta in the caller-mistake preamble (RuleViolation) and stores name/description on the record.

Edit ONLY the files assigned to you below. Other agents own the other files at the same time; if you believe a file outside your list must change, say so in your final answer instead of editing it.
Do not run rush build/test for the whole repo (another phase does that). You may run targeted vitest from packages/dreamux, e.g. \`cd ${ws}/packages/dreamux && npx vitest run tests/<file>.test.ts\`, and \`npx tsc --noEmit -p .\` there.
Do not commit. Final answer: a short plain-text summary of what you changed, anything left undone, and any friction you hit using this Dreamux workflow (as a TeamMate inside it).`;

phase('implement');
const implementations = await parallel([
  () => agent(`${common}

Your slice: the Workflow terminal notification (final.md section 1) and the agent started_at write (section 3, "started_at").
Files you own:
- packages/dreamux/src/service/completion-router/index.ts (WorkflowCompletionFact: drop result, add description, error, agents {total, completed, failed, stopped}, recordPath, journalPath; result moves to TeammateCompletionFact only)
- packages/dreamux/src/service/agent/completion-renderer.ts (Workflow branch renders the <workflow-notification> body exactly as final.md shows; TeamMate branch unchanged)
- packages/dreamux/src/service/workflow-service/run.ts (build the new fact at the terminal using paths.ts workflowRunRecordPath/workflowRunJournalPath; set call.record.started_at where executeAgent marks the call running)
- packages/dreamux/src/service/workflow-service/runner*.ts / journal.ts only if strictly needed for the above
- tests: packages/dreamux/tests/completion-renderer.test.ts, packages/dreamux/tests/admission-owner.test.ts, packages/dreamux/tests/workflow-service.test.ts (add: name/description stored; invalid meta rejected by run() as a validation error; syntax error still yields an async failed run; legacy record without the new fields loads; started_at set when running; terminal push has no result and counts sum to total).
Any other code that constructs a WorkflowCompletionFact or reads its .result must be fixed too — grep for it; if such a file is not in your list, report it.`, {
    label: 'notification',
    phase: 'implement',
    agentType: 'gpt-sol',
    intent: 'Implement the Workflow terminal notification and started_at',
  }),
  () => agent(`${common}

Your slice: layered workflow_status / workflow_list (final.md section 3) and the Command projection.
Files you own:
- packages/dreamux/src/service/workflow-service/mcp.ts (workflow_status takes optional phase: string|null — omitted = layer 1 overview, present (including explicit null) = layer 2 for that phase; descriptor text explains the layers and names the owner \`last\` tool for one agent's execution process; overview: run header incl. description, journal_path, output_file only when terminal, phases [{phase,total,queued,running,completed,failed,stopped}] in first-seen order, failed_agents [{index,name,phase,error}], no result payloads; layer 2: run header + agents [{index,name,label,status,started_at,settled_at,error,has_result}] for that phase; workflow_list rows add description; output schemas updated to match exactly)
- packages/dreamux/src/service/workflow-service/requests.ts (workflowRunResult / workflowAgentResult: add name, description, started_at — the Command surface keeps projecting the full record) and the request reader for the new optional phase argument
- tests: packages/dreamux/tests/mcp-result-projections.test.ts, packages/dreamux/tests/mcp-public-failures.test.ts, packages/dreamux/tests/teammate-dissolve-members.test.ts (only where they assert the workflow_status/list shape), plus a new packages/dreamux/tests/workflow-status-layers.test.ts covering: overview has no result payloads, phase counts sum to the agent total, failed list, output_file only when terminal, phase filter incl. explicit null, both layers validate against the declared output schema, list rows carry description.
Also add a test that the owner \`last\` read works for a Workflow (locked) TeamMate name, including after it is closed, if an existing test harness makes that practical (look at member-messaging.test.ts / workflow-service.test.ts fixtures); if not practical, explain why in your answer.
paths.ts already has workflowRunRecordPath / workflowRunJournalPath; use them.`, {
    label: 'status-layers',
    phase: 'implement',
    agentType: 'claude-sonnet',
    intent: 'Implement layered workflow_status and the Command projection',
  }),
  () => agent(`${common}

Your slice: documentation and the change note (final.md section 4). No source code.
Files you own:
- .agents/product/README.md (catalog entry: a Workflow push states facts and names record.json; workflow_status discloses in layers; meta rejected at submission)
- .agents/product/dynamic-workflow-usage.md (metadata now recorded and validated at submission; 4.2 status layers; 4.3 list description; a Terminal Notification subsection with the exact body from final.md)
- packages/dreamux/skills/shared/dynamic-workflow/SKILL.md (Run Tools: workflow_status layers, last for one agent's process, output_file; keep it concise — it is model-facing)
- .agents/domains/model-facing-writing.md (record the Workflow push shape and the layered status surface where that doc lists model-facing surfaces)
- packages/dreamux/skills/dispatcher/dreamux-maintenance/references/service-lifecycle.md (record.json gains name/description and agent started_at; the push names record.json as the read-only result location; keep current-state-only wording, no migration text)
- a new Rush change file common/changes/@excitedjs/dreamux/feat-workflow-model-visibility_2026-12-01-00-00.json, type "minor", packageName "@excitedjs/dreamux", email "noreply@users.noreply.github.com", plain note (no BREAKING:, no Rebuild:), describing: tagged terminal notification without the inlined result; record name/description/started_at (older records load with null); layered workflow_status without result payloads and with output_file; workflow_list description; invalid meta rejected by workflow_run.
Match the house style of each doc; read neighbouring entries first. When done run \`node ${ws}/.agents/scripts/check.mjs\` and fix what it reports in your files.`, {
    label: 'docs',
    phase: 'implement',
    agentType: 'claude-sonnet',
    intent: 'Update docs and the change note',
  }),
]);
log(`implement finished: ${implementations.filter(Boolean).length}/3 agents returned`);

phase('verify');
const verification = await agent(`
You are working in the dreamux monorepo at ${ws}. Three agents just implemented the approved change described in ${task}/technical-design/final.md (read it and ${task}/requirement.md). Their summaries:
${JSON.stringify(implementations, null, 2)}

Run the full gates from ${ws}, in order, and fix failures with minimal changes that stay inside the approved solution:
  node common/scripts/install-run-rush.js build
  node common/scripts/install-run-rush.js lint
  node common/scripts/install-run-rush.js test
  node common/scripts/install-run-rush.js typecheck:tests
  node .agents/scripts/check.mjs
  git diff --check
Never weaken a load-bearing test assertion to get green; if a failure looks like a real contract conflict, stop and report it instead of rewriting the test. Do not commit.
Final answer: for each gate, pass/fail with the decisive output lines; every fix you made (file + why); anything unresolved; any friction you hit as a Dreamux workflow TeamMate.`, {
  label: 'verify',
  phase: 'verify',
  agentType: 'gpt-sol',
  intent: 'Run all repository gates and repair failures',
});

phase('review');
const review = await agent(`
Review the uncommitted change in the dreamux worktree ${ws} (\`git -C ${ws} diff\` plus untracked files from \`git -C ${ws} status\`) against the approved scope in ${task}/requirement.md and ${task}/technical-design/final.md, and the repository rules in ${ws}/CLAUDE.md (entropy reduction, layering, no defensive code without a named scenario, load-bearing tests, config/state maintenance synchronization, changelog rules).
Report only real findings with a concrete failure scenario. Do not edit any file.
Verification phase report for context:
${verification}`, {
  label: 'review',
  phase: 'review',
  agentType: 'gpt-astra',
  intent: 'Independent reviewer: findings only',
  schema: {
    type: 'object',
    properties: {
      verdict: { type: 'string', enum: ['approve', 'changes_requested'] },
      findings: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            severity: { type: 'string', enum: ['blocking', 'non_blocking'] },
            file: { type: 'string' },
            line: { type: 'integer' },
            summary: { type: 'string' },
            scenario: { type: 'string' },
          },
          required: ['severity', 'file', 'line', 'summary', 'scenario'],
          additionalProperties: false,
        },
      },
    },
    required: ['verdict', 'findings'],
    additionalProperties: false,
  },
});

return { implementations, verification, review };

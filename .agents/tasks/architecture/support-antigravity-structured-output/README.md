# Support Antigravity structured output

## Current state

- Goal: Support session-bound outputSchema in @excitedjs/agent-runtime-antigravity via native agy stream-json when outputSchema is requested, without adding user-visible transport configuration
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/architecture/support-antigravity-structured-output/requirement.md)
- Final solution: [Resident stream-json structured output design](/.agents/tasks/architecture/support-antigravity-structured-output/technical-design/final.md)
- Verification: [Local gates, probes, and coverage limits](/.agents/tasks/architecture/support-antigravity-structured-output/verification.md)
- Solution review Issue: Not created.
- Blockers: None.
- Next action: Open PR to `next`, wait for required CI checks, and obtain merge authorization through an interactive card.
- Related tasks: Builds on [Integrate Antigravity runtime](/.agents/tasks/architecture/integrate-antigravity-runtime/README.md).

## Stage decisions

- 2026-12-01 intake: The operator confirmed Option B on an interactive card
  ("按方案 B 立项开发") to support `outputSchema` internally via native `agy`
  `stream-json` without adding a new user-visible transport configuration option.
- 2026-12-01 solution: The operator selected "确认方案并授权开发" on the
  solution-confirmation and development-authorization card, approving the
  recorded requirement, final solution, implementation boundary, and
  verification plan, and authorizing `implementation`.
- 2026-12-01 review adjudication (round 1): Independent review (`gpt-astra`)
  reported 4 blocking findings, 2 non-blocking findings, and 1 nit. The
  operator selected "修复全部（对齐 Claude Code 语义）" on the
  review-adjudication card, ruling to align `stream-json` resume semantics with
  Claude Code (retain `--conversation`, publish prior `session` and catch early
  startup exit errors, document the no-pre-stdin-handshake limitation) and
  authorizing all enumerated fixes.
- 2026-12-01 review adjudication (round 2): Independent re-review (`gpt-astra`)
  confirmed 6 of 7 round-1 items closed and surfaced 3 blocking findings plus 1
  non-blocking test timing issue and 1 doc nit. Presented one item at a time,
  the operator ruled:
  - Item 1/3: "方案 2：不等管道关闭，直接判失败" — match Claude Code, Codex, and
    Antigravity ACP by failing immediately on child exit without waiting for
    stdout EOF.
  - Item 2/3: "直接删掉 SIGINT 中断逻辑" — remove unused `SIGINT` mid-turn
    interrupt logic (`interrupt()` returns `idle` when idle and fails loudly
    when active; Core never calls `interrupt()` on TeamMates or Workflow steps).
  - Item 3/3: "修复这项" — retry retained `this.child.stop()` in public `stop()`
    after a failed fence teardown (matching Claude Code `stopAfterFatalTeardown`).
- 2026-12-01 final independent review: Independent holistic re-review
  (`gpt-astra`) verified all round-3 follow-through fixes with live Linux
  child-process probes and reported zero blocking findings. One non-blocking
  startup status-ordering polish (check child exit after `session` publish and
  before `ready` publish) and three stale doc sentences were also resolved.

## Review adjudication

| Finding | Disposition | Evidence and reason | Operator ruling affected |
| --- | --- | --- | --- |
| Non-existent `--conversation` on `start()` | Accept (align with Claude Code) | `agy stream-json` has no positive pre-stdin readiness handshake; `start()` publishes prior `session`, rejects on early startup exit before `ready` with any received native error, and documents the async limit. | 2026-12-01 review adjudication round 1 ("修复全部（对齐 Claude Code 语义）") |
| Two-turn `interrupt()` targeting Turn 1 during `sessionPublish` | Accept (superseded by round-2 item 2) | `handleLine` synchronously claims `pending.shift()` into `draining`; unused `SIGINT` mid-turn interrupt was subsequently removed per round-2 ruling. | 2026-12-01 round 1 & round 2 item 2 |
| Detached `setsid()` grandchild holding stdout FD deadlocks exit | Accept (Scheme 2) | Removed `stdoutEnded` wait entirely; `onExit` calls `transportLost` immediately, matching Claude Code, Codex, and Antigravity ACP. | 2026-12-01 round 2 item 1 ("方案 2：不等管道关闭，直接判失败") |
| Crash-vs-`interrupt()` race | Accept (remove `SIGINT` interrupt) | Core never calls `interrupt()` on TeamMates/Workflows; removed `SIGINT`/`activeInterrupt` state so `interrupt()` returns `idle` when idle and fails loudly when active. | 2026-12-01 round 2 item 2 ("直接删掉 SIGINT 中断逻辑") |
| Startup rollback swallowed `supervised.stop()` failure and cleared `this.child` | Accept | `startRuntime()` clears `this.child` only after `supervised.stop()` succeeds and throws `AggregateError` on cleanup failure. | 2026-12-01 round 1 |
| `stop()` after failed fence teardown never retried retained `this.child` | Accept | Public `stop()` catches rejected `fence.terminated()` and retries retained `this.child.stop()` before clearing the handle, matching Claude Code. | 2026-12-01 round 2 item 3 ("修复这项") |
| Windows `extra_env` case-insensitive `PATH` merge | Accept | Replaced object spread with `withEnvironmentOverrides(process.env, config.extra_env)`. | 2026-12-01 round 1 |
| Test assertions & timing flakiness | Accept | Added `realpath(cwd)`, `--conversation`, `turn.result` ordering, detached-grandchild crash, and fence-retry tests; replaced 60ms startup sleeps with child-exit synchronization. | 2026-12-01 round 1 & round 2 |
| Dead `writeStarted === false` branch & stale doc lines | Accept | Removed `PendingTurn.writeStarted` and synchronized `requirement.md` and `technical-design/final.md`. | 2026-12-01 round 1, round 2 & final polish |
| Late `turn.result(completed)` after `transportLost` failed a draining turn | Accept | Added `!this.ready` and `turn.finished` guards before and after `await this.sessionPublish` in `handleResult()`. | Follow-through fix inside round-2 item 1 ruling |
| Host stdout/stderr FDs left open when detached grandchild survives exit | Accept | Added `closeStdio()` destroying host `stdout`/`stderr` alongside `stdin.end()` on `transportLost()`, `stopRuntime()`, `terminateForFence()`, and startup rollback. | Follow-through fix inside round-2 item 1 ruling |
| State persistence failure left active display card unclosed | Accept | `terminateForFence()` emits `turn.ended(interrupted)` when `wasReady`, closing open Core cards cleanly without duplicating on subsequent `stop()`. | In-scope contract fix |
| `provider.test.ts` did not prove `createRuntime` routed to `StreamJsonRuntime` | Accept | Extended `provider.test.ts` to execute a fake `--json-schema` turn through `provider.createRuntime()` for both `acp` and `tmux` configs. | Test coverage fix |
| Transient `ready` published when resumed child already exited during `session` write | Accept | Moved the child-exit check after `session` publish and before `publishStatus('ready')`; verified in startup-exit test. | Final non-blocking polish |

## Development approval

- Status: Granted on 2026-12-01 through the solution-confirmation and
  development-authorization card ("确认方案并授权开发"), with review
  corrections ratified on 2026-12-01 (round 1 and round 2 cards).
- Approved implementation boundary: `@excitedjs/agent-runtime-antigravity`
  (`src/provider.ts`, `src/native-customizations.ts`, `src/stream-json/protocol.ts`,
  `src/stream-json/runtime.ts`), deterministic unit and fake-CLI tests, package
  README, 0.x `minor` plain Rush change file, and `.agents/` product/domain
  documentation updates. No changes to Dreamux Core, `dreamux-types`,
  `dreamux-utils`, `AntigravityConfig`, or maintenance config references.

## Delivery

- Pull request: [PR #501](https://github.com/excitedjs/dreamux/pull/501).
- Knowledge closeout: Complete.
  - `.agents/product/README.md`: Updated Antigravity structured output behavior.
  - `.agents/product/dynamic-workflow-usage.md`: Added Antigravity row to structured output table.
  - `.agents/domains/provider-runtime.md`: Updated Antigravity provider summary and source pointers.
  - `.agents/domains/state-config-and-files.md`: Updated `.agents` customization view scope to include structured-output `stream-json`.
  - `packages/agent-runtime/antigravity/README.md`: Updated structured output documentation.
  - `packages/dreamux/skills/dispatcher/dreamux-maintenance/`: N/A (`AntigravityConfig` and persisted state shapes are unchanged).
  - `.agents/glossary.md`, `.agents/root.md`, directory `CLAUDE.md`: N/A (no new domain terms, routing paths, or directory invariants).

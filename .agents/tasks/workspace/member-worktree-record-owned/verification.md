# Verification

## Local gates

Ran on Linux with Git 2.39.5 and Codex 0.180.0. The live Codex skip switch
was unset. Model-dependent cases stayed at their default opt-in setting.
Windows Job behavior requires a Windows host.

| Command | Result |
| --- | --- |
| `node common/scripts/install-run-rush.js install` | Passed using the public npm registry for this invocation. |
| `node common/scripts/install-run-rush.js build` | Passed. |
| `node common/scripts/install-run-rush.js lint` | Passed. |
| `node common/scripts/install-run-rush.js test --parallelism 1` | Passed across the workspace. Two default-parallel runs had intermittent Antigravity private tmux teardown failures. All 134 Antigravity tests passed on the serial run. |
| `node common/scripts/install-run-rush.js typecheck:tests` | Passed. |
| `node .agents/scripts/check.mjs` | Passed after setting task state to `done`. |
| `git diff --check` | Passed. |
| `node common/scripts/install-run-rush.js smoke-built-cli` | Passed. |
| `node common/scripts/install-run-rush.js change --verify --target-branch origin/next --no-fetch` | Passed. |
| `node --test common/scripts/tooling.test.mjs` | Passed (5/5). |
| `node common/scripts/check-internal-content.mjs --tree` | Passed. |

After the review corrections, all 115 affected tests in 12 files passed,
along with Rush lint and test typechecking. The preceding full run of the
Dreamux suite passed 1,470 tests with 46 skipped, dreamux-utils passed
227 with 39 skipped, and dreamux-types passed 81. Each package has one plain
`minor` change note. The public `TeamWorktreeCleanupState` union includes
`preparing` on the dreamux-types 0.x line.

## Evidence

- `worktree-materialize-cancel.test.ts`, `worktree-manager.test.ts` and
  `worktree-setup.test.ts` use real Git repositories. Setup validation,
  an occupied path, a dangling symlink, a missing registered checkout and
  an early abort all precede the first ownership write. A locked, detached
  registration at a `preparing` path is reclaimed before a successful retry.
  A checkout at another path stays intact. A failing post-checkout hook, a
  cancelled add, failed setup and failed or cancelled activation reclaim
  only the matching checkout. The tests check the Git registration, surviving
  branch, process termination and recorded transitions.
- `dreamux-utils/tests/supervised-child.test.ts` verifies that detaching
  releases the PID and a later stop leaves a deliberately daemonized
  descendant alive. The failed-setup case verifies that surviving descendants
  have stopped before Git rollback.
- `member-worktree.test.ts` covers Team-relative `HEAD` and `HEAD~1`, an
  existing branch ignoring an invalid base, both default workspace modes,
  a non-Git Team, a fresh spawn colliding with a foreign checkout, and a
  workspace move with the home guard and ignore boundary. Simulated
  interruptions recover through close of an open member, send or dissolution.
  A repeat close leaves a closed identity and its checkout unchanged. A
  concurrent send recovers the checkout and retains its running worktree.
  The setup-in-progress assertion now requires `preparing` because the
  owner writes it before Git starts. The test still requires `deleted`
  after cancellation. The dissolve test waits for the Team's final recorded
  deletion before checking both member checkouts and the Team directory.
- `team-dissolve-additional.test.ts`, `team-record-owner-lifetime.test.ts`,
  `team-store-lifetime.test.ts` and `teammate-dissolve-members.test.ts`
  cover lazy rebuild, joined turns, locked interrupted checkouts, startup
  recovery, publication during shutdown, cancellation before the closed
  write, stale precheck refusal, leader shutdown before forced removal,
  failure isolation by member name and retention of both unsettled states.
  The former bulk destruction assertions run across close and reclaim.
- MCP tests in the Team and member suites read `preparing` through both
  Team status tools, Team list and history, and TeamMate status. Compact
  TeamMate history keeps its existing fields.
- `workflow-worktree.test.ts` exercises isolated Team and Dispatcher agents,
  branch retention, checkout removal and cancellation during setup.

## Independent review and adjudication

Review target: the complete change against `next` and the delta on the first
record-owned #524 commit, by `gpt-sol` (defect-inventory re-check plus new
findings, with real-Git and real-dispatcher reproductions in disposable
copies) and `glm` (fresh full review). Neither wrote the code. The TeamLeader
reviewed the full source diff first and returned two corrections (newline
`--porcelain` parsing instead of Git 2.36+ `-z`; rollback failures keep the
original error).

| Finding | Disposition | Evidence and reason | Operator ruling |
| --- | --- | --- | --- |
| Killed `git worktree add` before HEAD is set leaves a detached `locked initializing` registration the branch-matched reclaim skipped | Accepted, fixed | Branch condition deleted; `preparing` reclaims any registration at the recorded path. Reproduction re-run passes. | — |
| Closing an already-closed `preparing` member reclaims concurrently with a send's reopen and can delete the new checkout | Accepted, fixed | The closed-record close branch deleted; close of a closed member is a pure read again. Reproduction re-run passes. | — |
| Unproven setup termination, then an immediate close reclaims `preparing` | Accepted as is; documentation corrected | Needs a failed SIGKILL / Job termination; affects only a never-activated checkout. | "接受现状，只改文档" |
| Another checkout registered at the path between precheck and add | Rejected | No caller creates worktrees at Dreamux's private path in that window (whitepaper §1); recorded in the solution's not-taken table. | — |
| Forced member reclaim ending `retained-error` is not logged | Rejected | Persisted on the identity and visible via status/history. | — |
| Reference does not mention branch residue after failed creation | Accepted, fixed | `service-lifecycle.md` states the branch is never deleted. | — |
| Malformed-config assertion narrowed to `.workspace/worktree` | Rejected | Matches the approved not-taken entry (cosmetic boundary). | — |
| Stale checker note | Accepted | Gates re-run at closeout below. | — |
| PR #524 review & Windows CI: `SupervisedChildOptions.killOnClose` leaked a Windows-only option to callers, and `supervised-child.test.ts` spawned a non-detached grandchild killed by the child Node process's own libuv Job on exit | Accepted, fixed | Removed `killOnClose` from `SupervisedChildOptions`, `launchWindowsChild`, and `WindowsJob.create`; `SupervisedChild.detach(): Promise<void>` clears `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` via `WindowsJob.detach()` before closing handles and rejects later `start()` calls (`gpt-astra` review); updated `supervised-child.test.ts`, `windows-job.test.ts`, and `worktree-materialize-cancel.test.ts` grandchild fixtures (`detached: process.platform === 'win32'`). | "utils 内部封装跨平台 detach (Recommended)" |
| PR #524 review: enumerate `store.names()` and throw on `null` in `TeammateCollection.assessWorktrees()` | Rejected; `closeAll` / `reclaimWorktrees` aligned to skip `null` | `AgentIdentityStore.read()` already throws real I/O errors and `LegacyStateError` (failing precheck closed), and `TransactionalStore` writes atomically to disk before updating memory; `null` is an inert directory without `identity.json` (such as legacy `turn.jsonl` residue, which must not block `team.dissolve`). Aligned `closeAll` and `reclaimWorktrees` via `openCollectionMember` to skip `null` directories too. | "保持 assessWorktrees，仅对齐空目录跳过 (Recommended)" |
| PR #524 review: `closedTeamRecordPatch` wrote active `cleanup: keep` checkouts as `cleanup-pending` before settling to `kept` | Accepted, fixed | Active `keep` checkouts commit directly as `kept` (`cleanupForce: false`), while `preparing` checkouts still preserve `preparing` for Git reclaim. | — |
| PR #524 review: share `worktreeNeedsMaterialize`, skip `retainedState` dirty/unmerged scan on `cleanup({ force: true })`, and share `describeCommandExit` | Accepted, fixed | Deduplicated in `agent/identity.ts`, `worktree/manager.ts`, and `worktree/foreground.ts`; covered by `worktree-cleanup-structure.test.ts`. | — |
| `gpt-astra` review: sync `.agents/domains/dispatcher-orchestration.md`, `state-config-and-files.md`, `add-worktree-setup-script/technical-design/final.md`, and `final.md` wording | Accepted, fixed | Updated all four documents to match `SupervisedChild.detach()`, direct `keep -> kept`, and `preparing` recovery. | — |
| `gpt-astra` review: thread Team worktree materialization inside `AgentService` input admission for a recovered `starting` Team bound to Feishu whose lazy setup fails | Rejected | Compound 3-fault scenario (whitepaper §1) and would thread a reverse Team callback into `AgentService` (whitepaper §6). | — |
| `gpt-astra` review: Member B with explicit `repo.path` pointing inside Member A's disposable checkout fails cleanup after A closes | Rejected | Inherited Dispatcher explicit-`path` behavior (`requirement.md` #1); unsupported caller topology (whitepaper §1). | — |

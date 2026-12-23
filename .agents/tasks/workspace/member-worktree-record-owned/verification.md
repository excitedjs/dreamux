# Verification

## Gates

Run on 2026-12-23 in the task worktree, before the first push:

- `node common/scripts/install-run-rush.js build`: pass.
- `node common/scripts/install-run-rush.js lint`: pass.
- `DREAMUX_SKIP_LIVE_CODEX=1 node common/scripts/install-run-rush.js test`: pass (dreamux: 117 files passed, 6 skipped; 1440 tests passed, 47 skipped).
- `node common/scripts/install-run-rush.js typecheck:tests`: pass.
- `git diff --check`: clean.

New coverage: `member-worktree.test.ts` (Team HEAD branching, setup, close and reopen, shared directory default, non-Git Team refusal, joint dissolve refusal and forced reclaim, close and host stop during setup), `workflow-worktree.test.ts` (option validation, `isolation: "worktree"`, `workflow_stop` during setup), `worktree-materialize-cancel.test.ts` (process-tree abort, cancelled `git worktree add`).

## Review

Independent review by three reviewers is in progress. First findings (gpt-sol), still open:

- A cancelled or failed `materialize` removes the target path even when the failure happened before `git worktree add` ran, so a path this creation never made can be deleted.
- `runProcessTree` settles on the root process exit only; on Windows `taskkill` exit 128 does not prove descendants exited.
- A `git worktree add` that exits non-zero after creating the checkout (for example a failing `post-checkout` hook) is not rolled back.
- A Team whose `managed-active` write fails after materialize leaves a closed record that says `deleted` over a real checkout.
- Dissolve removes member checkouts before the leader stops.
- A Team on the default (non-isolated) workspace inside a Git repository is reported as non-Git for a member `repo: { mode: "managed" }` without `path`.

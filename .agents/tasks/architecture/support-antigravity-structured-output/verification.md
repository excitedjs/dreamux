# Verification

Date: 2026-12-01.

## Repository gates

Executed against the complete current worktree (including all round-1 and round-2 ratified review fixes):

- `node common/scripts/install-run-rush.js build`: passed (10/10 projects).
- `node common/scripts/install-run-rush.js lint`: passed (10/10 projects).
- `node common/scripts/install-run-rush.js typecheck:tests`: passed (9/9 test-bearing projects).
- `DREAMUX_SKIP_LIVE_CODEX=1 node common/scripts/install-run-rush.js test --only @excitedjs/dreamux`: passed (with standard live-Codex skip warnings).
- `vitest run` in `packages/agent-runtime/antigravity` over `provider.test.ts`, `native-customizations.test.ts`, `stream-json-runtime.test.ts`, `acp-runtime.test.ts`, `acp-activity.test.ts`, `config.test.ts`, `transcript-reader.test.ts`: **7 test files, 106 tests passed**.
- `git diff --check`: passed.
- `python3 .agents/skills/dev-workflow/scripts/init_task.py check --domain architecture --slug support-antigravity-structured-output --allow-in-flight`: passed.

## Local environment exclusions

- `packages/agent-runtime/antigravity/tests/tmux-runtime.test.ts` (13 tests) failed locally solely because the `tmux` binary is not installed in this Linux container (`Error: Antigravity tmux binary was not found`). No `tmux/` source files were modified; CI Ubuntu/macOS jobs with `tmux` installed cover this suite.
- Live Codex tests in `@excitedjs/dreamux` were excluded via `DREAMUX_SKIP_LIVE_CODEX=1`.

## Deterministic coverage added

- `packages/agent-runtime/antigravity/tests/provider.test.ts` (9 tests):
  - Rejects `outputSchema` with `string` root, `array` root, or missing root `type` with `UnsupportedAgentRuntimeFeatureError('outputSchema')` before launching any process.
  - Routes `outputSchema` with root `type: 'object'` through `provider.createRuntime()` to `stream-json` (`--json-schema`) under both `transport: 'acp'` and `transport: 'tmux'` configs and materializes `.agents/rules/dreamux.md`.
- `packages/agent-runtime/antigravity/tests/native-customizations.test.ts` (4 tests):
  - Verifies `.agents/mcp_config.json` and `.agents/rules/dreamux.md` are materialized in provider cache when `outputSchema` is set even under `transport: 'acp'`.
- `packages/agent-runtime/antigravity/tests/stream-json-runtime.test.ts` (18 tests):
  - Protocol unit tests: incremental LF/CRLF line framing and flush, NDJSON `user` message encoding, forward-tolerant parsing of `init`, `result` (`structured_output`, `ERROR`, missing `structured_output`), `step_update` (`other`), and malformed lines (`parse_error`).
  - Fake-CLI child process tests: full CLI flag, `cwd`, and `extra_env` forwarding; lazy `sessionId` publication completed strictly before `turn.result` and submission settlement; `--conversation` forwarding and prior `session` publication on resume; startup rejection surfacing native JSON `ERROR` when child exits during startup (synchronized to child exit, no fixed timer); child-handle retention on failed startup rollback so Core's subsequent `stop()` sees unproven termination; multi-turn FIFO structured output (ignoring free-form `response`); loud failure when `SUCCESS` omits `structured_output`; mid-turn `ERROR` result; immediate failure, host stdout/stderr descriptor closure, and `degraded` transition on child crash even when a `detached: true` grandchild holds stdout open; no late `turn.result(completed)` after `transportLost` already failed a draining turn during `sessionPublish`; `conversation_id` mismatch rejection; `INTERRUPTED` without `turn.result`; `interrupt()` returning `idle` when idle and rejecting loudly when active; `stop()` during active turn; `RuntimeStateFence` persistence failure emitting `turn.ended(interrupted)` once; `RuntimeStateFence` lease revocation with retained child-handle retry in `stop()` after transient teardown failure; and child crash without `result` preserving stderr context.

## Native CLI probe evidence (`agy 1.5.20`)

Direct read-only CLI probes against installed `agy 1.5.20` confirmed:

- `--json-schema` rejects non-object and missing root `type` at startup with exit code `1` (`schema root "type" must be "object", got string|array`, `schema root must specify "type": "object"`).
- Combined flags `--input-format stream-json --output-format stream-json --json-schema <json> --dangerously-skip-permissions --add-dir <dir> --log-file <path> --model <model> --effort <effort>` parse cleanly and create the log file.
- `--conversation <missing-id>` with open stdin emits an `ERROR` `result` JSON envelope (`conversation "..." not found`) and exits `1` (~0.19s) without waiting for stdin.
- With open idle stdin and no missing `--conversation`, `agy --input-format stream-json --output-format stream-json` waits for the first stdin message before emitting `init` (no pre-stdin positive readiness handshake).

## Coverage limits

- Live real-model generation under `agy --input-format stream-json --output-format stream-json --json-schema` and cross-mode resume (`stream-json` -> `acp`/`tmux`) remain unverified on this host because `agy` headless/print mode returns `Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.` under the same environment where `agy acp` succeeds.
- Because `agy --input-format stream-json` has no positive pre-stdin readiness handshake (same as Claude Code `stream-json`), a `--conversation` missing-session exit that completes *after* `start()` returns surfaces asynchronously via child exit / failure rather than synchronously in `start()`, and never silently opens a fresh session.
- Windows runtime execution of `StreamJsonRuntime` has not been executed on a real Windows host locally; GitHub Windows CI runs the deterministic suite.

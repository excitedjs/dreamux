# Verification

## Local Checks

| Command | Result | Notes |
| --- | --- | --- |
| `node common/scripts/install-run-rush.js update` | Pass | Registered `@excitedjs/agent-runtime-pi` in workspace and updated `common/config/rush/pnpm-lock.yaml`. |
| `node common/scripts/install-run-rush.js build` | Pass | 11/11 packages built cleanly (including `@excitedjs/agent-runtime-pi`). |
| `node common/scripts/install-run-rush.js lint` | Pass | 11/11 packages passed ESLint (including no-sync-IO, provider import boundary, and 700-line cap) and Prettier. |
| `node common/scripts/install-run-rush.js typecheck:tests` | Pass | 10/10 packages with tests passed strict test typechecking (including `exactOptionalPropertyTypes`). |
| `cd packages/agent-runtime/pi && ./node_modules/.bin/vitest run` | Pass | 9/9 test files, 64/64 tests passed (including Round 1–3 regressions, `outputSchema` terminating-tool unit/runtime tests, and Devbox PR #500 review regressions). |
| Live `@earendil-works/pi-coding-agent@1.7.0` E2E smoke test | Pass | 7/7 live checks passed against real `pi 1.7.0` binary and live model API: diagnostic version gate (`0.74.2` rejected, `1.7.0` passed), fresh session + real turn + `token.usage`, cold `readRecentActivity` on Pi v3 JSONL, exact resume + context recall, `outputSchema` object root, `outputSchema` array root (wrapper/unwrap), and real stdio MCP server injection (`dreamux-probe` direct tool call) coexisting with `outputSchema`. |
| `node common/scripts/install-run-rush.js test` (initial full run) | Partial (9/10 packages passed) | `@excitedjs/dreamux` and all non-tmux packages passed. Unrelated `@excitedjs/agent-runtime-antigravity` `tests/tmux-runtime.test.ts` (13 cases) fails locally because `tmux` is not installed in this Linux container. |

## Coverage Limits and Residual Risks

- **No `tmux` binary in this local container**: Unrelated Antigravity tmux tests could not execute locally; CI runs on a runner with `tmux`.
- **Empty-session resume**: Pi flushes a new `.jsonl` file only upon the first user/assistant message (`_hasConversation()`), so resuming a session that stopped before receiving any prompt fails loud as a missing session rather than silently creating a fresh session.
- **Structured output (`outputSchema`)**: Implemented via Pi's official terminating-tool extension pattern (`dreamux_structured_output` with `constrainedSampling: { type: "json_schema", strict: "prefer" }` and `terminate: true`, ratified 2026-12-01). Turns ending without calling `dreamux_structured_output` fail loudly.
- **Mid-session extension session switches (B7b, deferred)**: Pi RPC emits no session-switch event when an optional custom extension calls `ctx.newSession()` or `ctx.switchSession()` (such as Pi's optional `examples/extensions/handoff.ts`). Dreamux retains the startup session identity.
- **Background `entry_appended` token usage (N3, deferred)**: Standalone background `usage` entries forwarded by Pi via `entry_appended` (such as cache warming) are currently ignored during live runs and are reflected on the next restart's `get_session_stats` seed (operator ruling 2026-12-01: auxiliary display info, no per-turn async polling needed).

## Independent Review Dispositions

Independent read-only review performed by `tm-pi-reviewer-kvb1yet` (`gpt-astra`)
against `@earendil-works/pi-coding-agent@1.7.0`, `packages/dreamux-types`,
`AGENTS.md`, and `engineering-whitepaper`. Dispositions ratified by operator
via interactive card on 2026-12-01 (15:09+08:00):

| Finding | Disposition | Evidence and reason | Operator ruling affected |
| --- | --- | --- | --- |
| B1 (concurrent idle `submit()` dual-`started` premature settle) | Accept & Fixed | Serialized prompt admission writes through admission ACK only (`controlChain` in `src/rpc.ts`); added concurrent `Promise.all([submit(A), submit(B)])` regression test. | Ratified 2026-12-01 |
| B2 (`abort()` preserves queued steer/follow-up after settling `stopped`) | Accept & Fixed | `rpc.abort()` now sends `clear_queue` before `abort` on `controlChain`; added regression verifying subsequent submit C never executes cleared B. | Ratified 2026-12-01 |
| B3 (unhandled `stdin`/`stderr` stream `'error'` crashes host) | Accept & Fixed | Attached lifetime `'error'` listeners on `stdin`, `stdout`, `proc.stderr`, and `stderrStream` before first I/O; added directory-collision stderr regression test. | Ratified 2026-12-01 |
| B4 (child exit during `start()` still publishes `ready`) | Accept & Fixed | Added `assertLiveStart(child, rpc)` across every async boundary in `startRuntime` and after `mkdir`; added exit-during-session-publish regression test. | Ratified 2026-12-01 |
| B5 (`SupervisedChild` dropped before confirmed tree stop) | Accept & Fixed | Retained `this.child` until `await child.stop()` succeeds (allowing retry on failure) and invoked `stopChildHandle` on unexpected root exit to clean descendants / Windows job. | Ratified 2026-12-01 |
| B6 (Pi `settings.json` `sessionDir`, two-token CLI flags, relative env) | Accept & Fixed | `resolvePiSessionsDir` now reads `<agentDir>/settings.json` `sessionDir`, uses two-token `--agent-dir`/`--session-dir` parsing, and resolves relative `PI_CODING_AGENT_DIR` against `cwd`. | Ratified 2026-12-01 |
| B7a (`--no-session` yields null `sessionFile`) | Accept & Fixed | `startRuntime` rejects `state.sessionFile === null` loudly; added `--no-session` regression test. | Ratified 2026-12-01 |
| B7b (mid-session extension `ctx.newSession()`, e.g. optional `/handoff`) | Defer | Pi RPC emits no session-switch event; optional example extension is not built-in. Documented in README and known limitations. | Ratified 2026-12-01 |
| B8 (cold-reader 20k cap drops newest; cursor re-walks from EOF across branch switch) | Accept & Fixed | Tail-preserving reverse scan keeps newest 20k lines; cursor pagination anchors both read window and tree walk at cursor entry. Added branch-switch and 20,003-entry regression tests. | Ratified 2026-12-01 |
| B9 (ambient `mcp.json` name collision overrides `pi.registerMcpServer`) | Accept & Fixed | Operator recommended namespacing Core MCP servers (`dreamux-` prefix). `mcp-extension.ts` now registers `dreamux-<name>` (`dreamux-teammate`, `dreamux-cron`, etc.) with `exposure: 'direct'`. | Operator ruling 2026-12-01: "我推荐你加一个 namespace，而不是裸注入 cron 这类 mcp server" |
| B10 (startup `session_start` blocking dialog deadlocks `get_state`) | Accept & Fixed | `rpc.ts` fails startup transport immediately when a blocking `extension_ui_request` arrives before `get_state` completes; added startup-dialog regression test. | Ratified 2026-12-01 |
| B11 (Windows CI path test assertions) | Accept & Fixed | Made `paths-and-version.test.ts` platform-aware with explicit POSIX and Windows `encodePiResolvedCwd` assertions. | Ratified 2026-12-01 |
| N1 (stale `resultText` across tool calls) | Accept & Fixed | Overwrite `lastAssistantText` (including `null`) on every terminal non-`toolUse`/non-`error`/non-`aborted` assistant message; added regression test. | Ratified 2026-12-01 |
| N2 (discovery `EISDIR` on `.jsonl` dir & discovery scan bound) | Accept & Fixed | `readSessionHeader` skips non-regular files cleanly, `findPiSessionFile` applies `createScanBudget` and throws neutral `ActivityError`, and `readPiRecentActivity` wraps unexpected errors; added `.jsonl` directory test. | Ratified 2026-12-01 |
| N3 (unstreamed cache-warmer `usage` entries) | Defer | Operator ruled auxiliary usage does not require per-turn async `get_session_stats` polling ("N3 其实没必要那么实时对齐，这只是个辅助信息而已"). Streamed `toolResult.usage` on `message_end` is now accumulated synchronously alongside `assistant` and `compaction_end` usage. | Operator ruling 2026-12-01 |
| N4 (regex structure assertion & redundant JSON deep-clone) | Accept & Fixed | Removed regex scan from `tests/import-boundary.test.ts` (ESLint enforces AST boundary) and removed redundant `JSON.parse(JSON.stringify(...))` in `src/activity-live.ts`. | Ratified 2026-12-01 |

### Round 2 Re-Review Dispositions

Holistic re-review by `tm-pi-reviewer-kvb1yet` (`gpt-astra`) returned
**Request Changes** with 6 blocking items and 4 non-blocking items. Operator
ratified fixing 9 items and keeping `extra_args` verbatim pass-through on
2026-12-01 (`修 9 项，extra_args 保持透传`):

| Finding | Disposition | Evidence and reason | Operator ruling affected |
| --- | --- | --- | --- |
| R2-B1 (`clear_queue` before `abort` race lets cleared B settle `completed` with A's text) | Accept & Fixed | `rpc.ts` now sends `abort` first (awaiting Pi's `waitForIdle()` + `agent_settled`) and then `clear_queue` while holding `activeAbort` to gate new `submit()` writes until both finish; added `rpc-edge-cases.test.ts` regression. | Ratified 2026-12-01 |
| R2-B2 (`abort()` blocked on `controlChain` behind slow extension slash command awaiting `ctx.waitForIdle()`) | Accept & Fixed | Decoupled `abort()` from `admissionChain` so `abort` writes immediately while `submit()` awaits `activeAbort`; added `rpc-edge-cases.test.ts` regression. | Ratified 2026-12-01 |
| R2-B3 (stdio stream `'error'` closes `PiRpcClient` without notifying `PiRuntime`) | Accept & Fixed | Wired `PiRpcClient` `onFatalTransportError` into `PiRuntime.handleUnexpectedFailure` and checked `!rpc.isClosed` in `assertLiveStart`; added both startup (`get_session_stats`) and post-ready `stdout` error regressions. | Ratified 2026-12-01 |
| R2-B4 (same-chunk `get_state` ACK + `extension_ui_request` falsely triggers startup-dialog failure) | Accept & Fixed | Marked `handshakeDone = true` synchronously inside `getState()`'s `handleResponse` callback once `sessionId` validates; added same-chunk dialog cancellation regression. | Ratified 2026-12-01 |
| R2-B5 (`resolvePiSessionsDir` ignores project-level `<cwd>/.pi/settings.json` `sessionDir`) | Accept & Fixed | `paths.ts` now reads `<cwd>/.pi/settings.json` `sessionDir` ahead of `<agentDir>/settings.json`, matching Pi 1.7.0 `SettingsManager.create(cwd, agentDir)`; added path and cold-read regressions. | Ratified 2026-12-01 |
| R2-B6 (`extra_args` session-selection flags such as `--continue` on fresh start) | Reject (keep pass-through) | Operator ruled to keep `extra_args` verbatim pass-through consistent with `codex` and `claude-code` rather than adding a CLI flag denylist (`--no-session` continues to fail loud via the runtime `sessionFile === null` check). | Operator ruling 2026-12-01: "修 9 项，extra_args 保持透传" |
| R2-N1 (`doStop()` calls `teardownNative()` twice on the same child and keeps the first error even if the second succeeds) | Accept & Fixed | `doStop()` only runs the post-`startTask` teardown pass when a new `child` or `rpc` appeared after the first attempt; added spy regression confirming 1 native `stop()` per public `stop()` and clean retry. | Ratified 2026-12-01 |
| R2-N2 (post-open `EIO` and out-of-range numeric timestamps escape `readPiRecentActivity`; `readdir` before budget) | Accept & Fixed | Wrapped post-open read/header/cursor errors into `ActivityError('unreadable')`, guarded `new Date(ts)` against `NaN`, and switched `findPiSessionFile` to streaming `opendir` under `createScanBudget`; added `EIO` and `1e20` timestamp regressions. | Ratified 2026-12-01 |
| R2-N3 (tree session hitting 20k cap on abandoned entries after a `parentId: null` root still emits `truncated: true` and empty `nextCursor`) | Accept & Fixed | Derived `branchTruncated` from `rootTruncated` when `hasTreeIds` is true; added 20,001 abandoned entries + `parentId: null` root regression. | Ratified 2026-12-01 |
| R2-N4 (`README.md` and `verification.md` N3 premise falsely states Pi does not stream cache-warmer usage) | Accept & Fixed (doc only) | Corrected wording in `README.md` and `verification.md` to note Pi forwards `entry_appended` background usage events which this provider currently ignores, keeping N3 deferred per operator ruling. | Ratified 2026-12-01 |

### Round 3 Re-Review Dispositions

Final holistic re-review by `tm-pi-reviewer-kvb1yet` (`gpt-astra`) confirmed
R2-B2, R2-B3, R2-B4, and R2-N4 are closed, and surfaced 5 small residual edge
cases (3 blocking, 2 non-blocking). Operator ratified fixing all 5 items on
2026-12-01 (`修复全部 5 项 (Recommended)`):

| Finding | Disposition | Evidence and reason | Operator ruling affected |
| --- | --- | --- | --- |
| R3-B1 (`abort` then awaited `clear_queue` leaves a window if an extension starts a new turn inside `agent_settled` before `abort` replies) | Accept & Fixed | `rpc.ts` now sends `clear_queue` first, synchronously settles only Dreamux queued submissions matching the behavior and text entries confirmed removed by Pi (avoiding settling delivered inputs when extensions enqueue other entries), loops `clear_queue` if an already-written prompt finishes an async `input` hook into `queued` while clearing (and clears once more after `abort` if needed), and preserves the earliest error across `clear_queue` and `abort`; covered in `rpc-edge-cases.test.ts` and `rpc-abort-races.test.ts`. | Ratified 2026-12-01 |
| R3-B2 (exact `_${sessionId}.jsonl` file in a >20,000-entry shared directory still hits `scan_unsupported` because `opendir` buffers all entries first) | Accept & Fixed | `paths.ts` now validates header ID and cwd immediately upon encountering a `_${sessionId}.jsonl` entry during `opendir` streaming, returning on first match while keeping the budget on remaining entries; added `paths-discovery-budget.test.ts`. | Ratified 2026-12-01 |
| R3-B3 (UTF-8 BOM in `settings.json` fails `JSON.parse` while Pi 1.7.0 `settings-manager.js:269` strips a leading `U+FEFF`) | Accept & Fixed | Stripped one leading `U+FEFF` before `JSON.parse` in `readSessionDirFromSettingsFile`; covered in `paths-and-version.test.ts`. | Ratified 2026-12-01 |
| R3-N1 (`stop()` overlapping `start()` causes `rollbackPartialStart` to invoke `stopChildHandle` a second time on a failing child) | Accept & Fixed | `rollbackPartialStart` skips `stopChildHandle(child)` when `this.stopped` is already true so `doStop()` remains the single teardown owner; added overlap regression in `rpc-edge-cases.test.ts`. | Ratified 2026-12-01 |
| R3-N2 (corrupt/missing parent line in a small un-truncated transcript reports `truncated: true` and an empty `nextCursor`) | Accept & Fixed | `activity-reader.ts` now sets `branchTruncated = hasTreeIds ? rootTruncated && parsed.boundReached : parsed.boundReached`; added small corrupt-parent regression in `activity-reader.test.ts`. | Ratified 2026-12-01 |

### Round 4 Closeout Adjudication

After verifying 100/100 consecutive passes on the 65.4 KB real-pipe interrupt
reproduction and confirming error preservation, `tm-pi-reviewer-kvb1yet`
surfaced two remaining custom-extension protocol-boundary races on Pi RPC:
(1) an already-written prompt delayed inside a custom async `input` hook
enqueuing after `abort` reaches Pi and being consumed if another custom
extension launches a continuation inside `agent_settled` before `abort` replies;
and (2) a custom `input` hook rewriting prompt text or an extension injecting
an identical-text queue item after Dreamux's submission was delivered, which
cannot be disambiguated from `clear_queue`'s raw string arrays because Pi RPC
assigns no queue message IDs.

Operator ruled on 2026-12-01 (`接受现状并记录限制，进入提 PR (Recommended)`):
accept the current implementation, document both Pi RPC protocol boundaries in
`packages/agent-runtime/pi/README.md` Known Limitations and this verification
record without adding speculative queue-mirroring state machinery, and proceed
to knowledge closeout and PR delivery.

### External PR #500 Review Dispositions (Devbox)

External review by Devbox on
[PR #500](https://github.com/excitedjs/dreamux/pull/500) returned **Request
Changes** with 2 blocking items, 4 non-blocking edge cases, and 3 nits (and
explicitly rejected adding an `extra_args` parser consistent with R2-B6). All 9
actionable items were fixed and covered by unit/regression tests:

| Finding | Disposition | Evidence and reason |
| --- | --- | --- |
| D-B1 (built-in `/skill:name` & prompt template expansion breaks `clear_queue` exact text match) | Accept & Fixed | `rpc.ts` now tracks user-message delivery via `message_start` (`role === 'user'`) to clear `queuedBehavior` on delivered submissions, and `settleMatchingQueued` runs a 2-pass match (exact text first, then newest-to-oldest undelivered queued submissions up to the unmatched cleared count); added `/skill:review` expansion regression in `rpc-abort-races.test.ts`. |
| D-B2 (cold-read pagination dead-end when an active branch ancestor lies outside the 20,000-record window) | Accept & Fixed | `activity-reader.ts` added optional `seek` parent-ID continuation to `PiCursor` so paging across >20,000 abandoned entries advances `windowEnd` until the missing ancestor is reached instead of returning empty `records` with `truncated: true` and no `nextCursor`; added 20,005-abandoned-entry continuation regression in `activity-reader.test.ts`. |
| D-N1 (FIFO named `*.jsonl` hangs `open()` during session discovery) | Accept & Fixed | `paths.ts` now `stat()`s candidates and verifies `isFile()` before `open(filePath, 'r')` in `readSessionHeader`; added POSIX FIFO regression in `paths-and-version.test.ts`. |
| D-N2 (exact 8 MiB line-aligned tail window drops the first complete line at `windowStart`) | Accept & Fixed | `activity-reader.ts` peeks 1 byte before `windowStart` (`windowStart - 1`) to check whether `windowStart` begins right after `\n`; added exact 8 MiB boundary regression in `activity-reader.test.ts`. |
| D-N3 (symlinked `reuse-cwd` workspace produces mismatched session directory encoding) | Accept & Fixed | `paths.ts` canonicalizes `cwd` via `realpath(cwd)` fallback `resolve(cwd)` in `resolvePiSessionsDir` and custom-dir header comparison; added symlink regression in `paths-and-version.test.ts`. |
| D-N4 (`childStopTask` not scoped to the specific `SupervisedChild` instance) | Accept & Fixed | `runtime.ts` now stores `childStopTask: { child: SupervisedChild; task: Promise<void> } | null` and checks `childStopTask.child === child`. |
| D-Nit1..3 (`rpc-abort-races.test.ts` silent early `return`, dead `wasEofLine` param in `activity-reader.ts`, missing `auto_retry_end` failure test) | Accept & Fixed | Replaced early `return` with explicit `expect`/`throw`, removed dead `allowTrailingPartial`/`wasEofLine` plumbing, and added `auto_retry_end` `success: false` regression in `rpc-abort-races.test.ts`. |

## Knowledge Closeout Audit

| Knowledge Owner | Status | Notes |
| --- | --- | --- |
| Task record (`.agents/tasks/architecture/integrate-pi-runtime/` & `.agents/tasks/architecture/README.md`) | Updated | Reconciled requirement, final solution, all operator rulings, verification evidence, and set `State: done`. |
| `.agents/product/README.md` | Updated | Added `Pi runtime provider` section describing user-visible behavior and limitations. |
| `.agents/domains/current-architecture.md` | Updated | Added `@excitedjs/agent-runtime-pi` to the Packages table. |
| `.agents/domains/provider-runtime.md` | Updated | Added `npm:@excitedjs/agent-runtime-pi` to official package-root defaults and added the `Pi External Provider` section with source pointers. |
| `.agents/domains/state-config-and-files.md` | Updated | Documented Pi operator state root, zero-disk-secret env MCP delivery, and `logsDir()/pi/` stderr log ownership. |
| `packages/dreamux/skills/dispatcher/dreamux-maintenance/references/config-envelope.md` | Updated | Added `npm:@excitedjs/agent-runtime-pi` to external agent runtime provider examples. |
| `docs/configuration.md` | Updated | Listed `npm:@excitedjs/agent-runtime-pi` (and `npm:@excitedjs/agent-runtime-antigravity`) under external `agents[].provider` refs. |
| Directory `CLAUDE.md` files | N/A | No directory `CLAUDE.md` exists for `packages/agent-runtime/pi` or other external provider packages. |
| `.agents/glossary.md` | N/A | No new overloaded terms introduced. |
| `.agents/root.md` | N/A | Existing routing already points to `current-architecture.md`, `provider-runtime.md`, and `state-config-and-files.md`. |

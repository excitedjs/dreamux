# Verification

## Scope

- Layer 1: Antigravity ACP pure-wire turn settlement (`packages/agent-runtime/antigravity/src/acp/runtime.ts`, `activity.ts`) removing live `transcript_full.jsonl` polling and write-order matching, adding wire-progress inactivity watchdog (`ACP_TURN_IDLE_TIMEOUT_MS`), partial non-`end_turn` isolation, `RequestError` wave/CoT closure, and first-seen tool narration boundary.
- Layer 2: Unified Core degraded runtime recovery (`packages/dreamux/src/service/agent/runtime-state.ts`, `runtime-generation.ts`, `service.ts`, `turn.ts`) with sticky synchronous lease-scoped `runtimeDegraded` tracking, single-flight retirement/relaunch via `ensureStarted({ wake })`, `stopGeneration` shutdown race protection, `RuntimeTerminationUnproven` retry on `stopForHost()`, Option 2A `wake: false` recovery, and `TurnTracker` extraction.
- Provider cleanup: Removed duplicate internal self-restart loops and mid-life fresh-thread fallback from `@excitedjs/agent-runtime-codex` and `@excitedjs/agent-runtime-claude-code`, adding synchronous `degraded` publication on Claude child exit and generation invalidation + single-flight teardown on Codex transport loss.

## Live ACP wire probes (`agy 1.5.27 acp --stdio`)

- Verified single-turn streaming order: `session/update` chunks and tool updates precede `PromptResponse({ stopReason: 'end_turn', usage })`.
- Verified concurrent/steered prompt handoff (reproduced independently by TeamLeader and `seed`): earlier `session/prompt` resolves early with bare `{ stopReason: 'end_turn' }` (~3–5 ms), merged response streams via `agent_message_chunk`, and final `session/prompt` resolves with `{ stopReason: 'end_turn', usage }`.

## Automated verification

- `node common/scripts/install-run-rush.js build`: PASS (11/11 packages).
- `node common/scripts/install-run-rush.js lint`: PASS (11/11 packages, including ESLint `max-lines`, Prettier, dependency-cruiser, knip).
- `node common/scripts/install-run-rush.js typecheck:tests`: PASS (10/10 packages).
- `node common/scripts/install-run-rush.js test`: PASS (10/10 packages, including rewritten pure-ACP tests, new `packages/dreamux/tests/degraded-runtime-recovery.test.ts` covering 7 Core recovery/race scenarios, and 6 targeted regression tests for all implementation review findings).
- `node .agents/scripts/check.mjs`: PASS.
- `node common/scripts/install-run-rush.js change --verify --no-fetch --target-branch next`: PASS.
- `git diff --check`: PASS.

## Independent review

- Solution review: `seed` (`Approve with changes`) and `gpt-astra` (`Request redesign`) reviewed the design; all verified findings were incorporated into `technical-design/final.md` before implementation.
- Implementation review round 1: `seed` (`Approve with minor notes`) and `gpt-astra` (`Request changes`, 5 P1 + 1 P2 reproduced edge cases). All 6 code findings, stale comments, KB updates, and Rush change files were resolved with dedicated regression tests.
- Implementation review rounds 2–3: `gpt-astra` verified all round-1 fixes plus two follow-up edge cases (Claude child exit during `ready` publication; unified ACP partial-settlement `discardTextBefore(minRemainingWriteSeq)` across `onTerminal` and `onRequestError` covering handed-off predecessors) and issued `Approve`.

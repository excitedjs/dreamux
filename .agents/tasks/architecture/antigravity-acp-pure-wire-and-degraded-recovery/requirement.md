# Requirement

## Initial request

- Fix two real production failures encountered with `@excitedjs/agent-runtime-antigravity` in ACP mode:
  1. `AcpRuntime` throws `Antigravity ACP transcript input does not match the native write order`, kills the `agy` child process, and enters `degraded`.
  2. Once an Antigravity (or Pi) runtime enters `degraded`, every subsequent submission fails indefinitely (`Antigravity ACP session is not ready`) until the entire Dreamux daemon is restarted.

## Current alignment

- Status: Confirmed by the operator on 2026-12-10 through the solution confirmation card (`"全量落地：纯ACP + Core彻底统一复活 (Recommended)"`).
- Confirmed current behavior and evidence:
  - **Incident class 1 (missing `USER_INPUT` on transient native executor failure):** When `agy` transiently loses a model after `fetchAvailableModels`, `session/prompt` logs `failed to construct executor: unknown model key ...`, writes no `USER_INPUT` to `transcript_full.jsonl` (though native `step_index` advances), and emits neither a JSON-RPC `RequestError` nor a non-`end_turn` stop reason.
  - **Incident class 2 (concurrent `session/prompt` goroutine reordering):** When multiple `session/prompt` requests arrive concurrently (e.g. three cron jobs firing at the same second), `agy` executes `SendUserCascadeMessage` in parallel goroutines and appends `USER_INPUT` to `transcript_full.jsonl` out of stdin write order (`#1, #3, #2`), immediately crashing `observeRecord()`.
  - **Live ACP wire evidence (`agy` 1.5.27, confirmed independently by TeamLeader and `seed`):**
    - Single prompt: `session/update` (`agent_message_chunk`, `tool_call`, `tool_call_update`, `usage_update`) streams strictly before `PromptResponse({ stopReason: 'end_turn', usage })`.
    - Simultaneous prompts and mid-tool steered prompts: `agy` resolves the earlier RPC with `{ stopReason: 'end_turn' }` within ~3–5ms (handing off the active turn waiter to the newer RPC), continues running tools and streaming the merged reply via `agent_message_chunk`, and resolves the latest RPC with `{ stopReason: 'end_turn', usage }` when the merged turn completes.
  - **Cross-provider `degraded` status audit:**
    - Core `RuntimeGeneration.ensureStarted()` only checked `if (this.live !== null) return;` and ignored `degraded` status.
    - `ClaudeCodeRuntime` had an internal lazy `ensureSession()` respawn on `submit()`; `CodexRuntime` had an internal exponential-backoff timer with `allowFreshFallback: true`; `Antigravity` (`AcpRuntime`, `StreamJsonRuntime`, `TmuxRuntime`) and `PiRuntime` had no recovery and stayed permanently bricked.
- Desired outcome:
  1. Remove live `transcript_full.jsonl` polling, parsing, `USER_INPUT` matching, and `NativeGroup` reconstruction from `AcpRuntime`; run ACP purely over the ACP JSON-RPC wire protocol with an inactivity watchdog.
  2. Make Core `RuntimeGeneration` the single owner of `degraded` runtime recovery across all providers (exact-resuming persisted `session_id` with current config, including `wake: false` completion delivery to already-live-but-degraded entities without waking dormant entities) and remove duplicate provider-internal self-restart paths from `ClaudeCodeRuntime` and `CodexRuntime`.
- Scope:
  - `@excitedjs/agent-runtime-antigravity` ACP runtime (`src/acp/runtime.ts`, `src/acp/activity.ts`) and tests.
  - `@excitedjs/dreamux` Core (`src/service/agent/runtime-state.ts`, `runtime-generation.ts`, `service.ts`) and tests.
  - `@excitedjs/agent-runtime-claude-code` (`src/runtime.ts`, `src/types.ts`, tests) — remove internal `ensureSession()` respawn on `submit()`.
  - `@excitedjs/agent-runtime-codex` (`src/runtime.ts`, `src/provider.ts`, `src/runtime-deps.ts`, `README.md`, tests) — remove internal background restart loop and silent `allowFreshFallback` fresh-thread fallback.
  - `.agents/domains/` KB updates and Rush change files if needed.
- Non-goals:
  - Changing cold `readRecentActivity` (which still reads `transcript_full.jsonl`) or `TmuxRuntime` live transcript observation.
  - Widening or changing the `AgentRuntime` ABI in `@excitedjs/dreamux-types`.
  - Adding provider-specific branches in Core.
  - Performing `git push`, opening a PR, publishing npm packages, editing host `~/.dreamux/config.json`, or restarting the local Dreamux daemon.
- Constraints and invariants:
  - Core stays strictly behind `AgentRuntimeProvider` / `AgentRuntime`.
  - Exact session continuity on recovery: restarting a `degraded` runtime from persisted `identity.json` always exact-resumes `session_id` and fails loudly if resume fails (never silently starting fresh).
  - Unproven teardown safety: if stopping a `degraded` runtime fails to prove the old child terminated, Core must not launch a second concurrent process against the same session, and host shutdown must still retry stopping that retained handle.
  - No `stopRuntime()` deadlock when closing or stopping an entity mid-recovery.

## Acceptance criteria

1. `AcpRuntime` does not open, read, or poll `transcript_full.jsonl`; `USER_INPUT` write-order mismatch errors cannot occur in ACP mode.
2. Single-turn, pre-tool narration cleared on any first `toolCallId`, failed tool without post-tool text (`resultText: null`), thought/message interleaving, simultaneous multi-prompt, and mid-turn steered prompt flows settle accurately from ACP wire events alone, sharing one frozen `RuntimeCompletion` across folded written prompts without blocking on unwritten prompts.
3. Confirmed non-`end_turn` stop reasons (`cancelled`, `refusal`, `max_tokens`, `max_turn_requests`) settle immediately without being overwritten by a later prompt's `end_turn`; `RequestError` closes live display cards with `turn.ended('failed')` (without `turn.result`) when no other written prompt stays open and fails handed-off predecessors rather than fabricating success; inactivity watchdog transitions silent stalled prompts to `transportLost()`/`degraded`.
4. Core `RuntimeGeneration` discards and restarts a `degraded` runtime on next `wake: true` submission and on `wake: false` completion push-back for an already-live-but-degraded entity (while dormant entities still never wake on `wake: false`), with zero async persistence-lag window and fresh `config.current()` + exact `session_id` resume.
5. `stopRuntime()` / `close()` / `stopForHost()` racing recovery never deadlocks and terminates any created runtime; unproven teardown throws `RuntimeTerminationUnproven`, prevents double-spawn, and remains reachable by `stopForHost()`.
6. `ClaudeCodeRuntime` and `CodexRuntime` no longer run duplicate internal self-restart loops; on unexpected child/transport loss they tear down, mark `degraded`, and let Core replace the generation on next use.
7. `rush build`, `rush lint`, `rush test`, `rush typecheck:tests`, `node .agents/scripts/check.mjs`, and `git diff --check` all pass.

## Decisions and unknowns

- Confirmed operator decisions:
  - 2026-12-09: Operator asked why ACP reads the native transcript at all and requested independent solution review from `seed` and `gpt-astra`.
  - 2026-12-10: Operator selected `"全量落地：纯ACP + Core彻底统一复活 (Recommended)"` on the solution confirmation card, authorizing full implementation of Layer 1 pure-ACP + Layer 2 unified Core `degraded` recovery (including `wake: false` recovery for live-but-degraded entities and removing duplicate internal recovery from `ClaudeCodeRuntime` and `CodexRuntime`).
- Known limitations:
  - Pure-ACP wire has no per-prompt turn ID on `session/update`; concurrent already-written prompts fold into one wave matching `agy` 1.5.27's observed handoff semantics. If a future `agy` release queues separate turns without folding, overlapping written prompts would share the wave's final text until wire correlation exists.
  - On a native executor error where `agy` returns an empty `end_turn` with zero chunks, ACP wire alone cannot distinguish that from a legitimate empty turn (`completed(null)`). If `agy` instead stalls without responding, the inactivity watchdog (`600_000` ms, reset on every `session/update`) triggers `transportLost()` -> `degraded` -> Core exact-resume recovery.

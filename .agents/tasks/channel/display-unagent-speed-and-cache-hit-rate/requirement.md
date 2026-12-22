# Requirement

## Initial request

- Operator requested collaborating across the `unagent` and `dreamux` repositories to add token/s generation speed and current prompt-cache hit rate display for unAgent, merged into Dreamux's existing Feishu COT usage line:
  `Context usage 8% | Token usage: total=2.1m input=2.1m output=24.4k`.
- Division of ownership confirmed by the operator: the peer unAgent team owns `unagent`, and this Dreamux team owns `dreamux`; both teams align the cross-repo contract and open PRs in their respective repositories.

## Current alignment

- Status: Approved and aligned across unAgent, Codex, Claude Code, and Pi (Antigravity omitted because ACP lacks cumulative usage, cache, and timing telemetry).
- Confirmed current behavior and evidence:
  - `packages/dreamux-types/src/activity.ts` defines `RuntimeActivity` arm `token.usage` with `inputTokens`, `outputTokens`, and `context: { usedTokens, windowTokens } | null`.
  - `packages/dreamux/src/service/dispatcher-core-events/conversation-projection.ts` passes `token.usage` unchanged through redaction.
  - `packages/agent-runtime/unagent/src/activity-live.ts` (`UnagentLiveActivity`) accumulates `usage.input` and `usage.output` from live and replayed (`session.resume`, `afterSeq: 0`) `model/usage` events across the session without resetting on `flushTurnUsage`, and emits one `token.usage` snapshot at `turn/completed`.
  - `packages/channel/feishu-channel/src/cot/card.ts` (`tokenUsageSummary`) formats `token.usage` as `Context usage <value> | Token usage: total=<count> input=<count> output=<count>`.
  - Upstream unAgent `model/usage` events already carry `usage: { input, output, cached?, reasoning? }` where `usage.input` already includes `cached` across all providers (must not be double-counted). The companion unAgent PR ([unagent-dev/unagent#25](https://github.com/unagent-dev/unagent/pull/25)) adds an optional sibling field `timing?: { generationMs: number }` (measured from first output content delta to stream end, excluding TTFT; falling back to full request wall time on content-less tool-only steps) on `model/usage`, persisted to `events.jsonl` so resume replay reconstructs cumulative speed.
- Desired outcome:
  - Carry cumulative prompt-cache counters and cumulative output generation speed counters from unAgent through Dreamux's neutral `token.usage` activity contract and append formatted speed (`tok/s`) and cache hit rate (`%`) to the Feishu COT usage line when available.
- Desired behavior:
  - **Cache hit rate**: Session-cumulative `sum(cached) / sum(cacheBase)`, where `cached` and `cacheBase` (`usage.input`) are accumulated only from `model/usage` events that report a finite non-negative `usage.cached`. When no request reported cache usage or `cacheBase === 0`, omit cache hit rate.
  - **Generation speed (`tok/s`)**: Session-cumulative weighted average `sum(speedOutput) / (sum(generationMs) / 1000)`, where `speedOutput` (`usage.output`) and `generationMs` (`timing.generationMs`) are accumulated together only from `model/usage` events with finite `timing.generationMs > 0` (paired numerator/denominator so historical pre-timing events on resumed sessions do not inflate speed). When no request reported positive `generationMs`, omit speed.
  - **Backward compatibility**: Additive, optional fields on both unAgent's `model/usage` event (no `protocolVersion` bump) and Dreamux's neutral `token.usage` activity. Older `unagent-daemon` builds without `timing` still display cache hit rate (from existing `usage.cached`) and gracefully omit speed. Runtimes that omit `cache` or `speed` (such as Antigravity, or older daemon/model responses lacking those fields) keep their existing COT line unchanged.
  - **Resume continuity**: Replaying historical `model/usage` events via `session.resume` (`seedUsageFromEvents`) reconstructs cumulative `cache` and `speed` counters identically to live turns.
- Scope:
  - `@excitedjs/dreamux-types`: optional additive `cache` and `speed` structured counters on `RuntimeActivity['token.usage']`.
  - `@excitedjs/agent-runtime-unagent`: accumulate paired `cache` and `speed` from live and replayed `model/usage` events and emit them on `token.usage`.
  - `@excitedjs/agent-runtime-codex`: optimistically populate native `cache` from `thread/tokenUsage/updated` (`total.cachedInputTokens` against `total.inputTokens`, which already includes cached input); omit `speed` (not reported by Codex app-server).
  - `@excitedjs/agent-runtime-claude-code`: optimistically populate native `cache` from `result.modelUsage[*].cacheReadInputTokens` paired against each cache-reporting model's total input (`inputTokens + cacheReadInputTokens + cacheCreationInputTokens`); omit `speed` (no native decode timing).
  - `@excitedjs/agent-runtime-pi`: optimistically populate native `cache` from `get_session_stats` and live `message_end` / `compaction_end` `usage` (`cacheRead` / `cacheWrite` / `input`, emitted when cache activity is reported, matching Pi's footer rule) AND native `speed` from `AssistantMessage.durationMs` on `message_end` (`role: 'assistant'`, paired with that assistant response's `usage.output`).
  - `@excitedjs/feishu-channel`: format optional `speed` and `cache` segments on the single-line `tokenUsageSummary()` output.
  - Unit tests across all affected packages, Rush change files, and `.agents/` knowledge closeout.
- Non-goals:
  - Implementing unAgent daemon timing or TUI display (owned by the `unagent` repository PR).
  - Adding `token.usage`, `cache`, or `speed` to Antigravity (`@excitedjs/agent-runtime-antigravity`), whose ACP protocol lacks cumulative usage, cache, and timing telemetry.
  - Fabricating local wall-clock stream timing for Codex or Claude Code where the native protocol reports no generation duration.
  - Cold activity replay (`readRecentActivity`) of `token.usage` (remains live-only).
  - Changing Dreamux config or persisted state files.
- Constraints and invariants:
  - Core stays behind the neutral `RuntimeActivity` seam; no unAgent-specific concepts leak into `dreamux-types`, core, or `feishu-channel`.
  - Formatting lives strictly in the Feishu COT display layer (`card.ts`); runtimes emit raw structured counters only.
  - `usage.input` already includes `usage.cached`; never add `cached` into `inputTokens` or `context.usedTokens`.
  - Paired denominators: `cache` accumulates `input` only for events reporting `cached`; `speed` accumulates `output` only for events reporting positive `generationMs`.

## Acceptance criteria

1. When unAgent emits `model/usage` with `usage.cached` (live or via `session.resume` replay), `UnagentLiveActivity` emits `token.usage` containing `cache: { cachedTokens, cacheBaseTokens }` without double-counting `cached` into `inputTokens` or `context.usedTokens`. Requests without `usage.cached` do not contribute to `cacheBaseTokens`.
2. When unAgent emits `model/usage` with `timing.generationMs > 0` (live or via `session.resume` replay), `UnagentLiveActivity` emits `token.usage` containing `speed: { outputTokens, generationMs }`. Requests without positive `timing.generationMs` do not contribute to `speed.outputTokens`.
3. When `cache` or `speed` telemetry is absent (including older `unagent-daemon` builds or other runtimes), the corresponding optional field is omitted from `token.usage` and the Feishu COT usage line stays identical to its existing output.
4. `tokenUsageSummary()` appends formatted speed and/or cache hit rate to the existing `Context usage ... | Token usage: ...` line using the operator-confirmed format, omitting whichever segment has no valid data.
5. `rush build`, `rush lint`, `rush test`, `rush typecheck:tests`, and `node .agents/scripts/check.mjs` all pass.

## Decisions and unknowns

- Confirmed operator decisions:
  - 2026-12-22: Speed aggregation metric for the COT usage line is session-cumulative average ("会话累计平均", `sum(output) / sum(generationMs)`), matching session-cumulative cache hit rate (`sum(cached) / sum(cacheBase)`).
  - 2026-12-22: Collaborate with the unAgent peer team in the shared chat and open separate PRs in `unagent` and `dreamux`.
  - 2026-12-22: COT usage line display format selected on interactive card: compact style (`紧凑风格`), appending `| <rate> tok/s` and `| Cache <percent>%` (e.g. `Context usage 8% | Token usage: total=2.1m input=2.1m output=24.4k | 42.3 tok/s | Cache 83%`), with `tok/s` rounded to at most 1 decimal place (dropping trailing `.0`) and cache hit rate rounded to whole percent.
  - 2026-12-22: Multi-runtime expansion approved into PR #520: optimistically populate native `cache` in Codex, Claude Code, and Pi, plus native `speed` in Pi (via `AssistantMessage.durationMs`), omitting unavailable metrics ("只补三家的 cache，但是 pi 应该是有 speed 的，我在 tui 上都能看到他的 speed", "追加到 PR #520 并立即实现 (Recommended)").
- Assumptions: None remaining.
- Blocking unknowns: None.

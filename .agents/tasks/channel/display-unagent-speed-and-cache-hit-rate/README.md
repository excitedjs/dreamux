# Display unAgent speed and cache hit rate in COT usage summary

## Current state

- Goal: Carry cumulative generation speed and prompt-cache hit counters from supported runtimes (unAgent, Codex, Claude Code, and Pi) through neutral token.usage activity into the Feishu COT usage summary line
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/channel/display-unagent-speed-and-cache-hit-rate/requirement.md)
- Final solution: [Final technical solution](/.agents/tasks/channel/display-unagent-speed-and-cache-hit-rate/technical-design/final.md)
- Solution review Issue: Omitted (small additive cross-repo feature with direct operator card approval).
- Blockers: None.
- Next action: None.
- Verification: [Commands, coverage, and residual risk](/.agents/tasks/channel/display-unagent-speed-and-cache-hit-rate/verification.md).
- Related tasks: Builds on [Display turn usage summaries](/.agents/tasks/channel/display-turn-usage-summary/README.md) and [Feishu conversation-of-thought cards](/.agents/tasks/channel/feishu-cot-conversation-cards/README.md).

## Development approval

- Status: Granted against the linked requirement and final solution (including the 2026-12-22 multi-runtime expansion).
- Source:
  - Initial slice: Operator selected "批准并开始实现 (Recommended)" on 2026-12-22T13:28:51+08:00 (after selecting compact format "紧凑风格" on 2026-12-22T13:18:57+08:00 and session-cumulative speed average "会话累计平均" on 2026-12-22T13:15:28+08:00).
  - Multi-runtime expansion: Operator requested optimistic population across Codex, Antigravity, Claude Code, and Pi ("继续扩展一下，看看 codex、agy、claude code 、pi 哪些能拿到这些数据，做乐观填充。拿不到的就算了") and answered the expansion decision card on 2026-12-22T13:52:16+08:00: "只补三家的 cache，但是 pi 应该是有 speed 的，我在 tui 上都能看到他的 speed" and "追加到 PR #520 并立即实现 (Recommended)".
- Approved implementation boundary: Optional `cache` and `speed` fields on `RuntimeActivity['token.usage']`; paired live and replay accumulation in `@excitedjs/agent-runtime-unagent`; native `cache` population in `@excitedjs/agent-runtime-codex` and `@excitedjs/agent-runtime-claude-code`; native `cache` and `speed` (`AssistantMessage.durationMs`) population in `@excitedjs/agent-runtime-pi`; compact-style formatting in `@excitedjs/feishu-channel`; unit tests, Rush change files, independent review, `.agents/` knowledge closeout, and PR #520 update targeting `next` (excluding merge). Antigravity (`@excitedjs/agent-runtime-antigravity`) remains unchanged because ACP lacks cumulative usage, cache, and timing telemetry.

## Delivery

- Pull request: [#520](https://github.com/excitedjs/dreamux/pull/520).
- Independent review: Initial slice approved on Round 2 (`APPROVE`); multi-runtime expansion reviewed through Rounds 3–6 (`B1`–`B4` and `N2`–`N4` resolved, `N1` defensive guard rejected and synthetic fixture fixed), ending in final holistic **`APPROVE`**.
- Knowledge closeout: Complete. Updated [Observing agents](/.agents/product/README.md#observing-agents), [Native Turn Usage Activity](/.agents/domains/provider-runtime.md#native-turn-usage-activity), [unAgent External Provider](/.agents/domains/provider-runtime.md#unagent-external-provider), Pi runtime notes, and `packages/agent-runtime/pi/README.md`.
- Unchanged owners: `.agents/domains/channel.md`, config/state/maintenance references, directory `CLAUDE.md`, `.agents/glossary.md`, and `.agents/root.md` are N/A because no channel routing/redaction invariant, persisted config/state format, glossary term, or root routing changed.
- Release notes: Generated additive Rush change files for `@excitedjs/dreamux-types`, `@excitedjs/agent-runtime-unagent`, `@excitedjs/agent-runtime-codex`, `@excitedjs/agent-runtime-claude-code`, `@excitedjs/agent-runtime-pi`, `@excitedjs/feishu-channel`, and `@excitedjs/dreamux` (no `BREAKING:` or `Rebuild:` impact).
- Coverage limit: Live verification against an updated `unagent-daemon` binary emitting `timing.generationMs` awaits release of companion PR [unagent-dev/unagent#25](https://github.com/unagent-dev/unagent/pull/25); Pi `get_session_stats` does not retain historical `durationMs` across restarts and Pi 1.11.0 `navigateTree({ summarize: true })` `branch_summary` usage is restored via startup stats; live Feishu UI rendering and live model-gated Codex suites were not exercised locally.

# Requirement

## Initial request

- Operator requested shortening the Feishu COT final token usage line on 2026-12-24:
  - Initial prompt: "简化一下 feishu cot 最终输出的那个用量信息。"
  - Proposed target: "现在是 Context usage 9% | Token usage: total=1.5m input=1.5m output=25.2k | 88.5 tok/s | Cache 97%，改成 ctx 9% | total=1.5m in=1.5m out=25.2k | 88.5 tok/s | cache 97%"
  - After asking about abbreviations for `total` and `cache` and comparing options, the operator confirmed option 1 ("1 吧"): retaining `total` and lowercase `cache`.

## Current alignment

- Status: Clarified; ready for final solution approval and implementation authorization.
- Confirmed current behavior and evidence:
  - `packages/channel/feishu-channel/src/cot/card.ts` (`tokenUsageSummary`) currently formats `RuntimeActivity['token.usage']` as:
    `Context usage <value> | Token usage: total=<count> input=<count> output=<count>` optionally followed by `| <rate> tok/s` and `| Cache <percent>%`.
  - `.agents/product/README.md` ("Observing agents" -> "A native turn closes with a compact usage line when metrics are available") documents the previous string verbatim.
  - Existing unit and integration tests asserting the old labels live in:
    - `packages/channel/feishu-channel/tests/feishu-cot-token-usage.test.ts`
    - `packages/channel/feishu-channel/tests/feishu-cot-delivery.test.ts`
    - `packages/channel/feishu-channel/tests/feishu-bind-access-ingress.test.ts`
- Desired outcome:
  - Render the Feishu COT token usage summary line in the shorter lowercase label format `ctx <value> | total=<count> in=<count> out=<count>`, with optional `| <rate> tok/s` and `| cache <percent>%`.
- Desired behavior:
  - Replace `Context usage <value>` with `ctx <value>` across all three context modes: percentage (`ctx 9%`), windowless count (`ctx 14.5k`), and missing context (`ctx n/a`).
  - Replace `Token usage: total=<count> input=<count> output=<count>` with `total=<count> in=<count> out=<count>`.
  - Keep `| <rate> tok/s` unchanged when `speed` is present with `generationMs > 0`.
  - Replace `| Cache <percent>%` with `| cache <percent>%` when `cache` is present with `cacheBaseTokens > 0`.
  - Keep all numeric rounding, count compaction (`k`/`m`/`b`, plain below 1,000), segment ordering, and optional-segment omission rules unchanged.
- Scope:
  - `@excitedjs/feishu-channel` COT formatter (`src/cot/card.ts`) and its unit/integration tests.
  - Product behavior catalog update in `.agents/product/README.md`.
  - Rush patch change file for `@excitedjs/feishu-channel`.
- Non-goals:
  - No changes to `RuntimeActivity['token.usage']` or `@excitedjs/dreamux-types`.
  - No changes to any agent runtime provider, Core projection, redaction, or public-progress allowlist behavior.
  - No changes to numeric calculation, rounding, or omission rules.
- Constraints and invariants:
  - Formatting stays solely in `@excitedjs/feishu-channel`'s display layer (`src/cot/card.ts`).
  - Public-progress COT mode continues to render the allowlisted usage summary line without leaking private fields.

## Acceptance criteria

1. With context percentage, speed, and cache present, `tokenUsageSummary()` renders `ctx 9% | total=1.5m in=1.5m out=25.2k | 88.5 tok/s | cache 97%` (for matching counters).
2. Windowless context renders `ctx <count>` (e.g. `ctx 14.5k`) and missing context renders `ctx n/a`.
3. Optional `speed` and `cache` segments render `| <rate> tok/s` and `| cache <percent>%` when valid and remain omitted when absent or zero-denominator.
4. All Feishu COT unit and delivery/public-progress tests pass against the new format, and full monorepo `build`, `lint`, `test`, and `typecheck:tests` gates pass.
5. `.agents/product/README.md` documents the updated user-visible usage line format.

## Decisions and unknowns

- Confirmed operator decisions:
  - 2026-12-24: Operator specified the target format `ctx 9% | total=1.5m in=1.5m out=25.2k | 88.5 tok/s | cache 97%` and confirmed option 1 ("1 吧") keeping `total` and lowercase `cache`.
- Assumptions:
  - Windowless (`ctx 14.5k`) and missing (`ctx n/a`) context fallbacks follow the same `ctx <value>` prefix replacement.
- Blocking unknowns: None.

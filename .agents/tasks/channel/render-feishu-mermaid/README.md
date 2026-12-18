# Render Mermaid flowcharts in Feishu replies

## Current state

- Goal: Show flowcharts inline and use the available width for interactive Feishu replies.
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/channel/render-feishu-mermaid/requirement.md)
- Final solution: [Final technical solution](/.agents/tasks/channel/render-feishu-mermaid/technical-design/final.md)
- Solution review Issue: Not created.
- Blockers: None.
- Verification: [Local checks and coverage](verification.md)
- Next action: None within the approved implementation scope.
- Related tasks: Builds on [Feishu presentation and artifacts](/.agents/tasks/channel/configure-feishu-card-mode/README.md). Related to [Feishu reply quality](/.agents/tasks/channel/improve-feishu-reply-quality/README.md).

## Operator direction

- 2026-12-16 12:23 UTC+8, on aligning flowchart presentation with the App: “可以，我感觉可以对齐 codex app 的实现。就按照你说的这个。”
- 2026-12-16 12:38 UTC+8, on choosing dependencies: “找那种超级轻量、用户多，职责单一的库”
- The questions about browserless rendering, direct PNG output, SVG and the App prompted a comparison of approaches. The approval below covers the selected libraries.
- 2026-12-16 12:49 UTC+8, on the width of ordinary reply cards: “你再给目前 feishu channel 的 card-mode 是这个富文本卡片的时候，给他的宽度改成 fill（好像叫这个，反正对齐 botmux 就行了）”

## Development approval

- 2026-12-16 12:48 UTC+8: The solution card requested approval for the [requirement](requirement.md) and [Pele and resvg-js design](technical-design/final.md) and authorization to implement them.
- Flowchart approval: Granted on 2026-12-16 at approximately 12:49 UTC+8. The operator answered the solution card with “按此方案开发 (Recommended)”.
- Approved implementation boundary: Feishu Channel reply guidance and outbound flowchart rendering for cards and posts, dependencies, Rush files, tests and owning documentation. No Core or live service changes.
- Width extension: On 2026-12-16 at approximately 12:51 UTC+8 the supplemental card requested authorization to extend the linked solution to interactive reply width. The operator answered “一起改成 fill (Recommended)” at approximately 12:52 UTC+8, approving Channel width selection and Transport serialization with tests and owning documentation in the same change.

## Implementation review

The [first review](verification.md#independent-review) identified a blocking
boundary issue. The R1 card on 2026-12-16 at approximately 13:22 UTC+8 asked
whether to separate an adjacent rendered diagram with missing blank lines
or leave the fence as source where the author omitted that separation.
Both choices restrict local file discovery to the original Markdown.
The operator replied “解释一下这个问题影响了什么”, requesting an explanation.
The follow-up at approximately 13:27 UTC+8 explained the potential unintended
upload, delivery failure and table formatting effects. The operator asked
“那你的解决方案怎么解决这个场景？” and later “这个兜底感觉有点难，真的能兜住吗？”
The [requested second opinions and local probes](verification.md#r1-design-check)
informed a revised proposal. On 2026-12-16 at approximately 15:42 UTC+8,
the revised R1 card offered “补空行并画图 (Recommended)” as its first option.
The operator requested an explanation of the recommendation. After seeing
the proposal illustrated, the operator explicitly selected that option at
15:49 UTC+8 with “ok，那就选第一项吧”. This authorizes identifying local
images and diagrams on the original text, replacing them together, adding
missing blank lines around rendered diagrams and testing both reply modes.

## Handover review rulings

On 2026-12-18 UTC+8, after a handover audit of PR #511 and its macOS/Windows CI
timeouts, the operator confirmed two follow-up rulings on interactive cards:

- Item 1/2 (19:44 UTC+8): “统一收归 feishu-transport (Recommended)” — unify
  original Markdown top-level source-position scanning (local images and closed
  top-level fences) and edit application in `@excitedjs/feishu-transport`,
  remove the duplicate `marked` dependency, CRLF offset mapper, and
  `applyImageEdits` from `@excitedjs/feishu-channel`, fix the reproduced
  definition-title overlapping-edit corruption, and update the Transport
  boundary records.
- Item 2/2 (19:45 UTC+8): “解耦编排测试 + 保留真实Worker冒烟 (Recommended)” —
  stub chart rasterization in delivery/adjacency/splitting/error orchestration
  tests (`feishu-reply-media.test.ts`) while keeping real Markdown scanning,
  uploads, and Transport; keep dedicated real compiled-worker integration tests
  (`feishu-flowchart-worker.test.ts`) with a 20-second timeout above the
  production 10-second worker deadline, without adding platform font heuristics
  or a persistent worker pool.

## Delivery

- Pull request: [#511](https://github.com/excitedjs/dreamux/pull/511).
- Knowledge closeout: [Affected owners and coverage](verification.md#knowledge-closeout).

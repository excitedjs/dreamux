# Feishu flowchart and width verification

## Local checks on 2026-12-16

- Used Node 22.23.4 on macOS arm64. Ran `node common/scripts/install-run-rush.js`
  with `update`, `install`, `build`, `lint`, `typecheck:tests`, `test`,
  `smoke-built-cli` and `typecheck`. All exited successfully. Dependency
  resolution used the public registry. The lockfile retains the prior key
  order for unrelated platform packages.
- The initial Feishu Channel suite passed 911 tests and Transport passed 246.
  After the comment and package guide corrections, build, lint, test type
  checking and the full tests passed again with 912 Channel tests.
  The full test run included the installed Codex checks. Dreamux reported
  warnings on stderr, including the normal exclusion of opt-in model cases.
  No model certification or deployed service test was performed.
- After the R1 correction the full Rush build, lint, typecheck:tests, test,
  smoke-built-cli and typecheck runs all passed. Feishu Channel passed
  919 tests and Transport passed 246. Both reply modes now exercise an
  adjacent table, a tab-only line, indented image examples, a reference
  image and multiple charts in one CRLF message. A separate test ensures
  that expanding an image title cannot introduce an extra diagram.
- Rush generated change files for Channel, Transport and Dreamux. The
  declaration check uses committed change files and runs again before push.
  The task validator with `--allow-in-flight`, staged leak and content
  checks, `git diff --cached --check` and `git diff --check` passed.

## Rendering and delivery

- Ran the compiled worker with network access denied. Its 806 × 344 PNG
  for the Chinese decision matched the unrestricted output byte for byte.
  Inspected that image and a 424 × 642 top-down version. Four nodes, three
  arrows and both labeled exits were legible on a white background. Also
  inspected compact arrows, spaced edge labels, and a literal `var(--_fg)`
  label. Sending a locally rendered sample used the existing image path.
- Three trials of the compiled preparation path with two diagrams each took
  about 0.39–0.49 seconds per reply with a local upload stub. This excludes
  platform latency. The installed files for Pele, resvg-js and its native
  component totaled 5.71 MiB on this host. Denying access to the native
  binary preserved a CRLF reply byte for byte with zero upload calls.
- The [reply tests](/packages/channel/feishu-channel/tests/feishu-reply-media.test.ts)
  exercise the tool, session, outbound orchestration, Markdown scanning,
  and transport with SDK IO and worker rasterization stubbed. They cover
  both representations, multiple diagrams, CRLF, mentions, local images,
  tables, definition-title duplicates, split cards, target selection,
  failed uploads, partial sends and ordered file receipts. Real compiled
  worker rendering (valid PNG bytes, LR/TD dimensions, Chinese labels,
  literal `var(--_fg)`, oversized 30,000-character comment source, repeated
  charts, invalid/empty/oversized-canvas fallbacks in interactive and post
  modes) is covered by the dedicated
  [worker integration tests](/packages/channel/feishu-channel/tests/feishu-flowchart-worker.test.ts)
  with a 20-second timeout above the production 10-second worker deadline.
  The [source preservation tests](/packages/channel/feishu-channel/tests/flowcharts.test.ts)
  cover examples, non-flowcharts, unclosed/tab-closed fences, unavailable
  workers, async worker errors and the 10-second worker deadline.
- The [transport tests](/packages/channel/feishu-transport/tests/transport.test.ts)
  check short and split cards including exact 28 KiB and one byte over,
  omitted width, posts and caller-owned cards. A channel notice containing
  a flowchart kept its code and its original card configuration.

## Limits

SDK captures establish the outbound payload. They do not establish how
every Feishu client displays post images or card width. The live daemon
was left unchanged. Chinese rendering was inspected on a host with suitable
system fonts. No fontless host or other OS was visually verified. Pele
covers a subset of Mermaid. Empty layouts and oversized canvases retain
source. A worker startup failure or deadline retains the entire diagram
batch as source. Image upload failures still fail the reply.

## Independent review

An independent reviewer inspected all 25 files in the staged change against
`next` after #510. Review included dependencies, routing, card scope, failure
handling, tests and documentation. Compiled probes covered both directions,
invalid and oversized layouts, native component availability, and exact and
over-budget payloads. Review did not exercise a deployed client, a worker
timeout or other operating systems.

| Finding | Disposition | Evidence and reason | Operator ruling affected |
| --- | --- | --- | --- |
| R1. Adjacent blocks can change meaning after diagram replacement. | Accepted and corrected | A four-space-indented example had zero local image nodes before replacement and one afterwards. A table consumed the diagram as a row. A following image definition lost its reference. Both scans now use original offsets and only rendered diagrams receive missing separators. | The operator selected the first option on the revised [R1 card](README.md#implementation-review). |
| R2. Leading Mermaid comments prevented recognition. | Accept | Skipping leading comment lines produced the same PNG as the unannotated graph. The non-flowchart test also includes a misleading comment. | Covered by the approved supported flowchart syntax. |
| R3. The package guide contained an outdated dependency list. | Accept | Consolidated dependencies under Boundaries to agree with the manifest and the approved renderer. | Documentation reconciliation only. |
| R4. The existing splitter drops Markdown reference definitions. | Defer | A 28,653-byte default envelope fit. Adding 20 bytes for width reached the pre-existing split path, where the lexer omitted a reference definition. The same issue occurs without width when the original budget is exceeded. | General split semantics are outside the width-only Transport extension. |

## R1 design check

Two independent advisors exchanged counterexamples through the TeamLeader.
The following in-memory probes used marked 15.0.12, the compiled Channel
and Transport helpers, synthetic paths and upload stubs. They tested the
design before a ruling. No example files were read or sent.

- A tab as the only character on a line between a diagram and an indented
  image example looks blank. After direct substitution, marked treated the
  example as part of the image paragraph. Adding a literal empty line
  restored the code block.
- A matrix combined 16 preceding contexts, 16 following contexts, nine
  separator patterns, two fence characters and LF or CRLF. Treating every
  whitespace-only line as a separator gained image nodes in 368 cases and
  lost them in 12. Requiring a literal empty line preserved the original
  local image paths and adjacent block types in all 9,216 cases. This is a
  constructed regression sample. It cannot predict client layout or error
  rates in ordinary messages.
- Reversing the two scans alone creates a different problem. Inlining a
  reference image can expand its multiline title into a paragraph. A fence
  in that title then creates a spurious diagram or hides a subsequent real
  diagram. Both outcomes were reproduced.
- The lexer omits reference definitions from its top-level token array.
  Searching for the next matching text can select a copy inside a definition
  title. Observing the tokenizer's source position and retaining only
  top-level fence tokens selected the intended occurrence in the probe.

The implemented invariant is to select both local image destinations and
diagram blocks on the original text, then apply their edits together.
Only those original image nodes can initiate file reads. Even a formatting
error cannot introduce an extra path through diagram substitution. This
preserves the original parser's interpretation of the input, including its
existing limitations. Blank lines serve only to separate displayed blocks.

The compiled correction ran against all 9,216 combinations again with a
stub worker and upload function. All matched the expected Markdown, with
zero missing or added local image paths and no adjacent block type changes.
This check exercises detection, original offsets and replacement independently
of PNG rendering. It does not test client rendering.

## Whole-change re-review

The independent reviewer rechecked all 25 files against `next` after #510
and found no new defects or unresolved blockers. The review confirmed
R1–R3 and the documented scope of R4. A separate 6,084-case adjacency
probe passed. Compiled probes covered both modes, both orientations,
leading comments, invalid and oversized diagrams, missing native support,
upload failure, partial receipts, notices, and the exact and over-budget
width cases. Both the implementer and reviewer simulated an unresponsive
worker. The ten-second deadline preserved the input, requested termination
once and made zero uploads. The reviewer did not repeat Rush or inspect
other hosts or deployed clients.

## Cross-platform test timing

In the [first linked run](https://github.com/excitedjs/dreamux/actions/runs/49749559444),
Vitest stopped the adjacent-chart case on macOS and the split-card case
on Windows at five seconds. Both ran the compiled renderer. An interim commit
raised those timeouts to 15 seconds while keeping 9 real worker spawns across
`feishu-reply-media.test.ts`; the handover refactor below replaced that with
deterministic worker stubs for orchestration tests and a dedicated 20-second
compiled-worker integration suite.

In the [subsequent Windows job](https://github.com/excitedjs/dreamux/actions/runs/49800576097/job/153560964696)
the split-card test received zero diagram uploads. The same revision had
already passed that suite in another Windows job. The result is consistent
with batch fallback, though the log does not distinguish its cause. The
fixture repeats a diagram around an empty and an oversized example.
Each copy incurred font loading and rasterization within a shared
ten-second budget. The worker now reuses the first raster in that batch.
The compiled worker returned the same PNG buffer in both slots, with null
for both unrenderable blocks. The channel still uploaded twice with distinct
keys and kept source order. Warm local trials of that batch fell from about
368 ms to 202–230 ms with stub uploads. Windows timings may differ.
The full local gates passed again. The independent whole-change review
confirmed per-reply isolation, distinct upload buffers and keys, propagation
of a second upload failure and unchanged split budgets in both modes.

## Handover audit and unification

Following handover of PR #511 on 2026-12-18, an independent whole-change audit
(`gpt-astra`) and operator rulings produced the following dispositions:

| Finding | Accept, reject, or defer | Evidence and reason | Operator ruling affected |
| --- | --- | --- | --- |
| H1. Split Markdown positioning between Transport (`token.raw` search) and Channel (`PositionedTokenizer` + duplicate `marked` / `applyImageEdits`) caused overlapping edits and corrupted output when a link reference definition duplicated a fence containing a local image. | Accept | Reproduced on compiled Channel/Transport. Unified single-pass top-level span scanning (`scanMarkdownMedia`) and edit application (`applyMarkdownEdits`) in `feishu-transport`, removed `marked` and duplicate offset/splice code from `feishu-channel`, and added LF/CRLF regression tests in both packages. | Operator selected “统一收归 feishu-transport (Recommended)” on Item 1/2 card (2026-12-18 19:44 UTC+8). |
| H2. Nine tests in `feishu-reply-media.test.ts` spawned real compiled workers (16 OS system-font scans per run; Linux `strace` confirmed `0/57/114/171` font file opens for `0/1/2/3` diagrams), causing macOS/Windows CI 5s timeouts. | Accept | Decoupled orchestration tests in `feishu-reply-media.test.ts` with a deterministic worker stub, kept dedicated compiled-worker integration tests in `feishu-flowchart-worker.test.ts` with a 20s timeout above the 10s production deadline, and preserved within-batch memoization in `flowchart-worker.ts` without adding font heuristics or a worker pool. | Operator selected “解耦编排测试 + 保留真实Worker冒烟 (Recommended)” on Item 2/2 card (2026-12-18 19:45 UTC+8). |
| H3. Nested tab-indented list items followed by a nested list item containing the same local image produced duplicate image offsets because `marked` expands leading tabs to spaces. | Accept | Reproduced during post-fix generative probe (65,000 cases). Updated `locateTokenSource` in `feishu-transport` to map tab-expanded leading spaces back to `\t` and added LF/CRLF regression coverage. | Within H1 unified Transport positioning scope. |
| H4. Oversized-source (>28 KiB comment) real-worker coverage, `def`-merged paragraph test precision, and closing-fence trailing-tab alignment (` *$` matching `marked@15`). | Accept | Added 30,000-character comment source to the `post` compiled-worker integration test, added real `def`-merged paragraph regression in `local-images.test.ts`, and added async worker error/deadline/tab-fence tests in `flowcharts.test.ts`. | Within H1/H2 test and positioning scope. |

After rebasing onto `origin/next` (after #512 and #513) and applying H1–H4, the
full local Rush gates (`update`, `build`, `smoke-built-cli`, `typecheck`,
`typecheck:tests`, `lint`, `test`, `change --verify`), `node .agents/scripts/check.mjs`,
and `git diff --check` all passed.

## Alpha HiDPI sharpness follow-up

After trying the published alpha (`0.31.0-alpha.g2c96b921dae0`), the operator
reported blurry/low-resolution inline Mermaid images.

- **Upload vs raster density check**: Downloading a live flowchart uploaded via
  `im.v1.image.create` (`image_type: 'message'`) returned exact byte-for-byte
  identical PNG dimensions and bytes (`1122 × 344`, 21,757 bytes), confirming
  Feishu does not resize on upload; the blur came from low source raster density.
- **Reproduction on the exact 3-node flowchart** (`A[安装 alpha] --> B[重启服务] --> C[健康检查通过]`):
  Pele laid out a `476 × 84` SVG. At `2x` zoom, the exported PNG was `952 × 168`
  (10.4 KiB), giving only ~1.0–1.3 physical pixels per CSS pixel across a
  ~700–950 CSS px fill-width card on a 2x HiDPI display.
- **Fix**: Raised the maximum raster zoom in `flowchart-worker.ts` from `2` to
  `4` while clamping both maximum side (`4096 px`) and total surface area
  (`8,000,000 px`, ~30.5 MiB RGBA, lower than the previous 64 MiB worst case)
  and keeping `scale < 1` fallback to source. The 3-node flowchart now exports
  at `1904 × 336` (23.9 KiB, ~2.0–2.7× density across a fill-width card on HiDPI
  displays) with identical layout proportions; a 10-node horizontal chain
  (`1237 × 84`) clamps cleanly to `4096 × 278` (40.6 KiB) and a 60-node chain
  still falls back to source.
- **Verification**: Added HiDPI pixel-dimension, pixel-area, and byte-size
  regression assertions to `feishu-flowchart-worker.test.ts` (including the
  exact 3-node diagram), visually inspected before (`952 × 168`) and after
  (`1904 × 336`) PNGs, and re-ran full local Rush, KB, and diff checks.

## Devbox review follow-up

Addressed all findings from Devbox review `pullrequestreview-6410476224`:

- **Frontmatter flowcharts (`discussion_r4977410139`)**: Replaced the regex
  pre-filter in `flowcharts.ts` with a lazy `pele/core` `detectType` call (only
  imported when a reply contains a closed top-level `mermaid` fence), so YAML
  frontmatter flowcharts render cleanly while frontmatter non-flowcharts still
  skip worker startup. Added unit and compiled-worker regression coverage.
- **Sanitized fallback diagnostics & macOS CI (`discussion_r4977410146`)**:
  Confirmed the macOS CI jobs in [Actions run 50293874225](https://github.com/excitedjs/dreamux/actions/runs/50293874225)
  were cancelled by GitHub Actions after 15m queued due to macOS arm64 runner
  capacity (never executed). Added sanitized fallback reason reporting
  (`deadline`, `worker-error`, `render-null` + diagram count, zero diagram text
  or raw parser errors) to `flowchartEdits`, wired to `FeishuOutbound` warning
  logs and asserted in `flowcharts.test.ts` and `feishu-flowchart-worker.test.ts`.
- **Scanner entropy simplification (`discussion_r4977410153`)**: Simplified
  `scanMarkdownMedia` in `feishu-transport` to track only top-level token start
  offsets (clamping each top-level end to `Math.min(nextStart, start + token.raw.length)`),
  removing `extendLast`, the merge-mirroring overrides, the redundant `fenced`
  set, and the duplicate top-level child dispatch.

## Peer review follow-up

Addressed all five findings from peer review `pullrequestreview-6425027700`
after operator approval ("都修了吧"):

- **Malformed YAML frontmatter guard**: Guarded both the lazy `pele/core`
  import and per-block `detectType` calls in `flowcharts.ts`, keeping invalid
  blocks as source, reporting sanitized fallback counts (`render-null` /
  `worker-error`), and allowing other valid flowcharts in the same reply to
  render. Added unit regressions in `flowcharts.test.ts`.
- **Tab-after-list-marker scanner regression**: Updated `locateTokenSource` in
  `feishu-transport` to recognize tabs inside leading quote/list-marker
  indentation (`isContainerIndentTab`), resolving the `-\t...` + tab-indented
  continuation regression against `next`. Verified with unit regressions across
  LF/CRLF and a 30,000-case differential fuzz against `origin/next`.
- **Removed unused legacy exports**: Removed `localMarkdownImages` and
  `replaceLocalMarkdownImages` from `@excitedjs/feishu-transport`, migrated
  `local-images.test.ts` to `scanMarkdownMedia` / `applyMarkdownEdits`, and
  updated package/domain docs and the Rush change note.
- **CommonMark info-string matching**: Matched `mermaid` fences by the first
  whitespace-delimited word of `fence.lang`, adding positive and non-matching
  prefix tests in `flowcharts.test.ts`.
- **`marked` tokenizer coupling**: Exact-pinned `marked` to `15.0.12` in
  `@excitedjs/feishu-transport`, changed missing top-level token starts in
  `scanMarkdownMedia` from silent skip to fail-loud error, and added a test
  exercising every top-level block kind.

## Knowledge closeout

The unified Transport Markdown scanning/edit ownership and Channel rendering
and spacing rules fit the approved design and operator rulings. The
[product catalog](/.agents/product/README.md) and
[channel domain](/.agents/domains/channel.md) describe the public behavior,
single-pass positioning boundary, and delivery order. The
[Channel guide](/packages/channel/feishu-channel/CLAUDE.md),
[Channel README](/packages/channel/feishu-channel/README.md),
[Transport README](/packages/channel/feishu-transport/README.md) and
[maintenance reference](/packages/dreamux/skills/dispatcher/dreamux-maintenance/references/builtin-feishu.md)
cover responsibilities, dependencies (`marked` exclusively in Transport; Pele
and resvg-js in Channel's flowchart worker), and operator guidance. The
[task index](../README.md) links the decision record. No new routing,
overloaded terms or persisted settings require root, glossary or migration
changes.

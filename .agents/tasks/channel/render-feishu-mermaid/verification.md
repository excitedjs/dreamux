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
  exercise the tool, session, compiled renderer and transport with SDK IO
  replaced. They cover both representations, multiple diagrams, CRLF,
  mentions, local images, tables, layout bounds, a diagram larger than the
  message budget, split cards, target selection, failed uploads, partial
  sends and ordered file receipts. The [source preservation tests](/packages/channel/feishu-channel/tests/flowcharts.test.ts)
  cover examples, non-flowcharts, unclosed fences and unavailable workers.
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
on Windows at five seconds. Both run the compiled renderer. Only tests
that exercise that worker now allow fifteen seconds for the worker's
ten-second deadline plus fixture and transport work. A timeout fallback
still fails the PNG or upload expectations. The worker deadline, every
assertion and the repository defaults are unchanged. The full local build,
lint, typecheck:tests, test, smoke-built-cli and typecheck runs passed again.
The whole-change reviewer also compared the TypeScript syntax trees of the
five affected test definitions (nine cases) and confirmed that removing
the local timeout arguments leaves their logic and assertions unchanged.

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

## Knowledge closeout

The original-source and spacing ruling fits the approved Channel implementation
and the width-only Transport change. The [product catalog](/.agents/product/README.md)
and [channel domain](/.agents/domains/channel.md) describe the public behavior
and delivery order. The [Channel guide](/packages/channel/feishu-channel/CLAUDE.md),
[Channel README](/packages/channel/feishu-channel/README.md),
[Transport README](/packages/channel/feishu-transport/README.md) and
[maintenance reference](/packages/dreamux/skills/dispatcher/dreamux-maintenance/references/builtin-feishu.md)
cover responsibilities, dependencies and operator guidance. The
[task index](../README.md) links the decision record. No new routing,
overloaded terms or persisted settings require root, glossary or migration
changes.

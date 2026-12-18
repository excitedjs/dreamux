# Inline flowcharts for Feishu replies

## Decision

Keep the existing Markdown input and image upload contract. Apply the
[requirement](../requirement.md) inside `@excitedjs/feishu-channel`.
Replace eligible flowchart fences in agent replies and use the available
width of interactive replies. Keep literal code available through an outer
example fence or an ordinary text fence.

### Why this renderer

The inspected desktop build has a preview path that tries Pele when enabled
and can fall back to Mermaid.js. The view displays SVG and can rasterize it
for image export. This does not establish the switch value for any account.
Feishu [card Markdown](https://open.feishu.cn/document/feishu-cards/feishu-card-cardkit/components/markdown)
and [post Markdown](https://open.feishu.cn/document/server-docs/im-v1/message-content-description/create_json)
use uploaded image keys. The [message image formats](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/guide/faq)
include PNG and omit SVG.

Use [Pele 1.13.0](https://registry.npmjs.org/pele/1.13.0) for layout and
[resvg-js 2.6.2](https://registry.npmjs.org/@resvg%2Fresvg-js/2.6.2)
for rasterization. The [Pele API](https://pele.run/api) supports loading
only the flowchart module and has no runtime package dependencies.
[resvg-js](https://github.com/thx/resvg-js) loads a platform binary and
can render with installed fonts. On macOS arm64 their three npm archives,
including the [matching binary](https://registry.npmjs.org/@resvg%2Fresvg-js-darwin-arm64/2.6.2),
totaled 2.56 MiB compressed and 5.71 MiB unpacked. These figures exclude
fonts and vary by platform. npm reported 2.80 million downloads for
[Pele](https://api.npmjs.org/downloads/point/2026-12-08:2026-12-14/pele)
and 9.56 million for
[resvg-js](https://api.npmjs.org/downloads/point/2026-12-08:2026-12-14/@resvg%2Fresvg-js)
over the same week. Counts include automation.

The [SebastianJS package](https://registry.npmjs.org/sebastianjs/0.4.0)
exposes a PNG call but pulls in jsdom, Mermaid, fontkit and a rasterizer.
A second engine would increase the install cost for all users. Skip it and
keep the source when a diagram cannot be rendered.

## Delivery path

1. Update the Feishu `reply.text` description to explain how to author
   flowcharts and how to show literal source. Preserve the existing guidance,
   tool schema and selection of `card_mode`.
2. In `FeishuOutbound.sendText`, after resolving the conversation, call
   `@excitedjs/feishu-transport`'s `scanMarkdownMedia` once on the original
   Markdown. Transport remains the sole `marked` owner: its tokenizer records
   exact top-level block spans so omitted link reference definitions cannot skew
   either local image destinations or closed top-level fenced code blocks, and
   both sets are disjoint by construction. For agent replies, Channel filters
   closed top-level `mermaid` fences lazily with `pele/core`'s `detectType`
   (pure JS, no diagram layout or rasterizer loaded) so YAML frontmatter,
   leading comments and flowchart aliases match the pinned renderer without
   spawning a worker for unsupported diagram families. Processing either
   replacement first can expose code to the other scan, and splitting
   positioning across two packages caused overlapping edits when a reference
   definition duplicated a fence containing an image example.
3. Load the renderer only for a matching flowchart. Use `pele/core` and
   `pele/diagrams/flowchart`. Disable links, image loading and direction
   changes. Do not supply icon, math or network resolvers. Keep the
   library's input and edge limits. Use dimensions from layout to bound the
   raster before allocation because a long chain can produce a huge bitmap
   even from short source. Keep the CPU work off the daemon event loop
   with a short-lived Node worker for replies containing diagrams. Rasterize
   identical sources once in that worker and return a result per occurrence
   so repeated diagrams retain their upload order and position. No pool,
   persistent cache or service. Terminate a stalled worker after ten seconds
   and retain the original reply if the batch cannot finish.
4. Use a fixed, readable light theme. Pele emits CSS variables that can
   [turn black in static renderers](https://github.com/iriyak/pele2svg).
   Resolve the flowchart's generated presentation attributes to concrete
   colors and font values before rendering, leaving label text untouched.
   Keep this conversion local to the pinned renderer. Do not build a CSS
   engine. Rasterize to an opaque PNG using system fonts in memory at up to
   4x scale so small diagrams remain sharp inside fill-width cards on high-DPI
   displays. If the local renderer fails, including a missing native binary,
   leave the affected block intact. Skip empty layouts and those that cannot
   fit within 4096 pixels per side and 8 million total pixels (~32 MiB RGBA)
   at native 1x scale. Do not log diagram content or raw parser errors; log
   only a sanitized fallback reason (`deadline`, `worker-error`, or
   `render-null`) and diagram count when rendering falls back to source.
5. Upload each successful PNG through `bot.uploadImage`, followed by the
   original local images and artifacts before any message send. Apply all
   image and diagram edits together in source order through Transport's
   `applyMarkdownEdits`. Add missing empty lines around each rendered diagram
   using adjacent line endings. A tab-only line can continue a paragraph.
   Consecutive diagrams share a separator. These gaps preserve presentation.
   File selection never depends on them. Keep upload errors visible through the
   existing failure path. Only local render failures retain source. Measure the
   rewritten Markdown using the current transport's 28 KiB serialized limit and
   preserve text and file receipt order.

## Interactive reply width

The reference client's ordinary Markdown card sets `update_multi: true`
and `width_mode: "fill"`. The previous [presentation design](/.agents/tasks/channel/configure-feishu-card-mode/technical-design/final.md)
preserved the platform width by omission. The new operator request changes
only ordinary reply cards, including replies without diagrams.

The channel chooses fill for `card_mode: interactive` (including its default).
Pass the platform width through the transport's optional send options.
Apply it to generated Card JSON 2.0 content, including the empty envelope
used to compute the split budget and every part that is sent. Keep the
transport default unchanged for calls without a width. This protects
channel notices, which share the same send method. Leave native posts,
explicit cards and the config schema untouched.

## Implementation boundary

Change the Feishu Channel tool description, outbound preparation, its
dependencies (removing any duplicate `marked` dependency), Rush lock and change
files, focused tests and owning docs. Reflect the new code-fence behavior in the
product catalog, channel domain, package README and applicable maintenance
guidance. Extend Feishu Transport for width serialization and unified
single-pass Markdown media/fence scanning and edit application, plus its tests,
documentation and Rush change file. Keep Core, shared provider types, agent
runtimes, other cards, config, permissions and persistent state unchanged. No
migration, live daemon upgrade or restart is required for development.

## Verification and limits

- Exercise an actual compiled worker with network access unnecessary. Check
  PNG dimensions, visible strokes, contrasting backgrounds and legible
  Chinese labels on the decision example. Inspect the image as well as the
  bytes. Check `A-->B`, `A --> |label| B`, `graph TD` and `flowchart LR`.
  Include a label containing literal CSS variable text. Record font and
  platform coverage, time and installed footprint. Verify the failure
  behavior for invalid diagrams and a renderer that cannot load.
- Test mixed valid and invalid diagrams, a literal outer fence, unmatched
  fences, inline code, repeated blocks, CRLF, ordinary images, mentions,
  tables and attachments. Assert no renderer load for plain replies and
  channel notices. Preserve existing tests.
- Check that short and split interactive replies carry fill width with and
  without diagrams, including the serialized 28 KiB boundary. Check that
  a default transport send, native post and explicit card are unchanged.
- Capture both envelopes with a fake bot or SDK. Verify image placement,
  splitting after replacement, target, upload failures, partial sends and
  ordered receipts. Distinguish payload checks from actual client display.
  A sample in the original conversation can demonstrate a rendered PNG.
- Run Rush update, build, lint, test and test type checking via the repository
  launcher. Complete independent review, knowledge checks and diff checks.
  Record any unverified client, platform or font behavior.
- This design targets basic static flowcharts. Syntax parity with Mermaid.js,
  custom CSS, built-in fonts, editable diagrams and the desktop theme are
  outside scope. If reliable basic rendering needs another dependency or a
  materially larger conversion layer, revisit the design before expanding it.

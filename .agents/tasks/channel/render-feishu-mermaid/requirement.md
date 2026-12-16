# Render Mermaid flowcharts in Feishu replies

## User scenario

An agent can explain a decision with a fenced Mermaid flowchart. A reader
should see the diagram between the relevant paragraphs in Feishu, without
copying code to a separate editor or asking the agent to prepare a file.

The operator asked whether the Codex App experience could carry over to
`reply`. The [task record](README.md) quotes the direction and library
preference. The original approval covers criteria 1–5. The subsequent width
request adds criterion 6.

## Existing behavior and evidence

- In the conversation trials, the operator saw the example as code in
  both a Markdown card and a native post. An inline PNG could be sent
  separately. These observations concern the tested message surfaces.
- [The reply tool](/packages/channel/feishu-channel/src/tools/messaging-tools.ts)
  forwards the channel's configured presentation to
  [outbound delivery](/packages/channel/feishu-channel/src/outbound/index.ts).
  It uploads local images and artifacts before sending.
  [The transport](/packages/channel/feishu-transport/src/transport/message-content.ts)
  preserves code examples and measures the rewritten Markdown for each message.
- The inspected desktop preview can render Mermaid as SVG. Its renderer
  selection is conditional. Matching the authoring experience does not
  require the same renderer selection or an interactive editor.

## Acceptance criteria

1. In an agent's `reply.text`, a closed, standalone, top-level `mermaid`
   fence containing a supported `flowchart` or `graph` becomes one inline
   PNG in its original position. Multiple diagrams retain their order.
   Cover both `interactive` and `post`. No extra tool arguments are needed.
2. The Chinese example with a decision and two labeled exits shows all
   four nodes, three directed edges, both branch labels and legible glyphs
   on a host with Chinese fonts. Verify both top-down and left-to-right
   layouts, compact arrows and spaced edge labels.
3. Leave other diagram families, ordinary code, literal examples inside
   outer fences, character drawings and incomplete blocks intact. Preserve
   surrounding Markdown, including mentions, images, line endings and tables.
   Select both images and flowcharts from the original Markdown. Add missing
   empty lines around rendered diagrams to keep them separate from adjacent
   blocks. An indented example must never become a file read due to rendering.
   On a local render error keep that block's source and continue the reply.
4. Preserve [the existing delivery contract](/.agents/product/README.md)
   for routing, upload failures, serialized size limits, partial sends,
   attachment order and receipts. Channel notices and explicit cards are
   unchanged.
5. Render locally on demand. Use small, widely used packages with distinct
   responsibilities. Avoid a browser install, external rendering service,
   separate CLI, temporary image files and a second rendering engine.
6. Apply `config.width_mode: "fill"` to every ordinary interactive reply,
   including text-only messages and each split part. Retain `update_multi`.
   Match the reference client's ordinary reply card. Native posts have no
   card width. Preserve channel notices, explicit cards, question cards,
   binding cards and activity cards. Do not add a configuration key.

## Assumptions and limits

The first scope is static flowcharts. Rich editing, exact desktop styling,
theme switching, all Mermaid diagram types and platform-wide Markdown
changes are outside scope. Chinese output depends on installed font coverage.
Record any untested host configurations. A live client check is separate
from an outbound payload test.

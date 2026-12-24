# Channel Tasks

## Scope

- Channel provider, routing, transport, and conversation-presentation capabilities.

## Code signals

| Area | Current code signal |
| --- | --- |
| Channel provider contract | `packages/dreamux-types/src/channel.ts` |
| Dreamux Channel integration | `packages/dreamux/src/channel` |
| Built-in Feishu Channel | `packages/channel/feishu-channel` |
| Feishu transport | `packages/channel/feishu-transport` |

## Child Scopes

## Tasks
- [Channel Input Assembly Record](/.agents/tasks/channel/channel-input-assembly/README.md) — Preserve the channel-input runtime assembly decision (routing/display split), whose vehicles were later deleted by the #350 cleanup.
- [Feishu Access Foundation Records](/.agents/tasks/channel/feishu-access-foundations/README.md) — Preserve the Feishu access decisions: pairing access V3, allow_chats trust semantics, and inbound attachments.

- [Feishu conversation-of-thought cards](/.agents/tasks/channel/feishu-cot-conversation-cards/README.md) — Render dispatcher and TeamLeader conversations as conversation-anchored Feishu COT cards through a neutral, display-only core projection.
- [Refine Feishu COT and binding cards](/.agents/tasks/channel/refine-feishu-cot-and-binding-cards/README.md) — Bound plain-text COT tool results by line count, restore Team runtime context on binding cards, distinguish route-removal notifications, and complete superseded COT cards successfully
- [Feishu slash commands](/.agents/tasks/channel/add-feishu-slash-commands/README.md) — Handle /stop, /teams, and /dissolve deterministically in the Feishu channel through one extensible command table
- [Align Codex command display parsing](/.agents/tasks/channel/align-codex-command-display/README.md) — Show the inner shell script in Codex tool rows instead of the shell launcher wrapper
- [Display turn usage summaries](/.agents/tasks/channel/display-turn-usage-summary/README.md) — Implement native context and cumulative token usage as the final assistant activity.
- [Refine COT tool details and notification display](/.agents/tasks/channel/refine-cot-tool-details-and-notifications/README.md) — Restore a sixth-level RESULT heading above the divider after native COT visual comparison; preserve #403 output and status behavior.
- [Keep question-card replies in their topic](/.agents/tasks/channel/fix-question-card-topic-routing/README.md) — Send explicit card replies and route settlements from the actual card's conversation.
- [Redact tool call arguments and invocations](/.agents/tasks/channel/redact-tool-call-arguments/README.md) — Run every projected tool.call member through the redactor, removing the argument/invocation exemption so a secret in a command or its arguments cannot reach a chat surface
- [Simplify Feishu replies with native Markdown](/.agents/tasks/channel/simplify-feishu-replies/README.md) — Send native rich-text replies with inline mentions, preserve inbound peer formats and initial topic reply guidance, and expose actionable send errors.
- [Read Feishu inbound messages as text](/.agents/tasks/channel/read-feishu-inbound-as-text/README.md) — Deliver every inbound Feishu message to the model as one text body whose mentions use the outbound reply syntax, with cards reduced to their text and attachments plus a lark-cli pointer, and replies sent as Markdown cards again
- [Filter list_bindings by target and Team](/.agents/tasks/channel/add-list-bindings-filters/README.md) — Answer a precise Feishu binding question with optional exact-match query parameters instead of returning the whole routing table
- [Feishu /bind and /help slash commands](/.agents/tasks/channel/add-bind-and-help-slash-commands/README.md) — Add /bind <team_name> and /help to the Feishu slash-command table, and settle whether the table needs an argument-parsing library
- [Subscribe to Feishu document comments](/.agents/tasks/channel/subscribe-document-comments/README.md) — Let a caller subscribe one Feishu document so the comment events Feishu pushes for it reach that caller's own recipient, and let the channel drop a subscription whose Team can no longer answer
- [State where a document comment is anchored](/.agents/tasks/channel/state-the-comment-anchor/README.md) — Stop presenting Feishu's truncated quote as the anchored text, and carry the anchor facts Feishu does give: whole-document vs anchored, the anchor id, and whether the anchored content was deleted.
- [Refine the ask_user_question card](/.agents/tasks/channel/refine-ask-user-question-card/README.md) — Keep a question card answerable for 24 hours, and let one card carry the explanation that precedes its questions
- [Hide Claude Code subagent activity](/.agents/tasks/channel/hide-claude-subagent-activity/README.md) — Report only the main agent's activity from the Claude Code runtime; a subagent's envelopes produce no runtime activity
- [Feishu extension input delivery contract](/.agents/tasks/channel/add-extension-input-delivery/README.md) — Let a Feishu extension deliver card-related input from its own channel instance, observe the submission outcome, and constrain delivery to the expected bound Team.
- [Support converted Feishu topic groups](/.agents/tasks/channel/support-converted-feishu-topic-groups/README.md) — Allow ordinary Feishu groups switched to thread message format to operate as Collaboration Spaces with one Team per topic.
- [Stream opt-in reasoning into Feishu COT](/.agents/tasks/channel/stream-cot-reasoning/README.md) — Display native reasoning increments with a Thinking prefix, throttle COT updates, and label TeamMate messages to their leader.
- [Stop a Feishu event redelivery from opening a duplicate COT card](/.agents/tasks/channel/stop-feishu-redelivery-duplicate-cards/README.md) — A Feishu inbound event that the platform re-pushes because the acknowledgement missed its deadline must not open a second COT card or re-run inbound work the first delivery already did.
- [Configure Feishu reply presentation and artifacts](/.agents/tasks/channel/configure-feishu-card-mode/README.md) — Allow ordinary Feishu replies to select interactive cards or native posts, render local Markdown images, and send non-image artifacts
- [Align Antigravity COT display](/.agents/tasks/channel/align-antigravity-cot-display/README.md) — Align Antigravity runtime activity projection so Feishu COT cards render cleanly and consistently
- [Improve Feishu reply depth and quality](/.agents/tasks/channel/improve-feishu-reply-quality/README.md) — Eliminate the reply-quality gap between Dreamux Feishu turns and direct TUI/Desktop turns caused by MCP-only reply routing and group-chat framing
- [Add Feishu bind_channel group access controls and Team-scoped /cot toggle](/.agents/tasks/channel/add-feishu-bind-access-and-cot-controls/README.md) — Allow Dispatcher bind_channel to opt a whole group into trust and per-group mention policy, and add Team-scoped /cot on/off/status control
- [Feishu bind_channel Unmentioned Cooldown Override and COT-Off Mention Reaction Fallback](/.agents/tasks/channel/add-feishu-bind-unmentioned-cooldown/README.md) — Allow Dispatcher and TeamLeader whole-group bind_channel calls to override per-conversation unmentioned aggregation cooldown, and restore Get/OnIt reactions on @-mentioned messages when Team COT is off
- [Render Mermaid flowcharts in Feishu replies](/.agents/tasks/channel/render-feishu-mermaid/README.md) — Show Mermaid flowcharts inline and use the available width for interactive Feishu replies
- [Display unAgent speed and cache hit rate in COT usage summary](/.agents/tasks/channel/display-unagent-speed-and-cache-hit-rate/README.md) — Carry cumulative generation speed and prompt-cache hit counters from supported runtimes (unAgent, Codex, Claude Code, and Pi) through neutral token.usage activity into the Feishu COT usage summary line
- [Fix Feishu COT error termination and provider failure parity](/.agents/tasks/channel/fix-feishu-cot-error-termination/README.md) — Ensure Feishu COT cards reliably terminate and display error reasons across all runtime providers and error paths
- [Simplify Feishu COT token usage summary format](/.agents/tasks/channel/simplify-feishu-cot-usage-summary/README.md) — Shorten the Feishu COT token usage summary line labels to ctx, total/in/out, and lowercase cache while preserving all counters and omission semantics
- [Simplify Feishu COT modes to off/on/verbose and support Dispatcher /cot](/.agents/tasks/channel/simplify-feishu-cot-modes/README.md) — Unify Feishu COT display modes around off/on/verbose, default trust_group and require_mention=false Teams to off, support /cot for both Teams and the Dispatcher, and simplify the COT policy plumbing

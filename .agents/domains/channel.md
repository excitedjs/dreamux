# Channel

What: how a Channel provider reaches Dreamux core, and how the built-in Feishu
provider owns targets, routing, Collaboration Spaces, inbound content, and
conversation display.

Read this before changing Channel provider contracts, the Channel MCP delegate,
Channel-owned routing or Collaboration Space state, inbound recipient
selection, or the Core event source a Channel subscribes to.

## Ownership

A Channel provider owns platform I/O, inbound normalization, target resolution,
provider-specific tools, message ownership facts, and **routing**: which
conversation reaches which Team, and what a Collaboration Space is. Dreamux core
owns Channel session lifetime, the Command port a Channel invokes, the scoped
Core event source it subscribes to, generic MCP forwarding, and a read-only
configured-Channel inventory. Core holds no binding table, no target model,
and no Collaboration Space container.

The built-in Feishu provider lives outside the host package:

- package: `@excitedjs/feishu-channel`
- provider ref: `builtin:feishu`
- source: `/packages/channel/feishu-channel/`

Core loads it through the same registry/catalog shape as an external Channel
provider. The Feishu package depends on `@excitedjs/dreamux-types` and
`@excitedjs/feishu-transport`; it must not import `@excitedjs/dreamux`. The
transport package is the sole owner of the Lark SDK and raw Feishu platform I/O:
it parses events and exposes narrow request wrappers, while the channel package
decides when those calls are allowed.

Routing state is Channel-owned durable state. Core supplies a per-dispatcher
state root and nothing else — the filename, the schema, and what counts as a
valid document belong to the Channel.

Source:

- `/packages/dreamux-types/src/channel.ts`
- `/packages/dreamux/src/channel/catalog.ts`
- `/packages/dreamux/src/channel/external-channel-provider.ts`
- `/packages/dreamux/src/registry/`
- `/packages/channel/feishu-channel/src/provider.ts`
- `/packages/channel/feishu-transport/src/transport/feishu.ts`
- `/packages/dreamux/tests/package-boundary-guards.test.ts`

## Contracts

### Configured Channel inventory

The dispatcher-scoped `channel.list` Core Command is available through the
admin socket and the Channel's in-process `invoke` port only, so a host can
inspect configured Channels without an agent turn. It has no public CLI
wrapper; the public CLI is reserved for host lifecycle operations.

The metadata contract and stopped-dispatcher behavior are owned by
[`service/CLAUDE.md`](/packages/dreamux/src/service/CLAUDE.md). This read-only
inventory adds no routing or provider-tool authority to Core.

Source:

- `/packages/dreamux/src/service/channel-service/commands.ts`
- `/packages/dreamux/src/service/channel-service/index.ts`

### Channel sessions

Each live dispatcher builds one `ChannelInstance` per configured channel and
holds it by dispatcher-local `channel_id`. The first configured channel is the
primary/default egress channel. `ChannelService` builds, holds, hands out, and
closes those instances and nothing else.

`ChannelSession` is the direct, same-process lifecycle: `initialize(port)` loads
and validates Channel-owned state and attaches event consumers but must not open
external input, `start()` opens external I/O, and `close()` stops it and awaits
the Channel-owned mutation tail. That split is what makes
subscribe-before-admission provable.

For Feishu, the session composes and closes the bot, access, routing, outbound,
display, and tool owners. `FeishuTeamSubmitter` owns liveness, pending inbound
COT correlation registration/release, and Core submission. `FeishuInboundRouter` owns
delivery/fallback and slash routing. Provisioning holds the submitter and keeps
the first submission inside its `inFlight` and `guarded` operation: waiters
must not proceed after route publication but before that submission settles.
Outbound owns where every send lands and binding notices; card actions observe ask-user registry expiry
and own settlement IO. Tools hold actual owners rather than session callbacks.
COT holds the already-created client and lifecycle; Core Commands hold the
invoker received at initialize. Neither needs a getter back into the session.

Everything a Channel reaches Core through is the `ChannelCorePort`: the shared
Command invoker and one read-only, dispatcher-scoped event source. A Channel
names a Command, hands it a payload, and gets one answer; both public adapters
bind the same registry, so a Channel gets no smaller catalog and no private door.

Source:

- `/packages/dreamux/src/service/dispatcher-service/index.ts`
- `/packages/dreamux/src/service/channel-service/index.ts`
- `/packages/channel/feishu-channel/src/session/session.ts`
- `/packages/channel/feishu-channel/src/session/submitter.ts`
- `/packages/channel/feishu-channel/src/inbound/router.ts`
- `/packages/channel/feishu-channel/src/bot.ts`
- `/packages/channel/feishu-transport/`

### Provider tools and MCP

Core names this channel's MCP server after its provider, not its configured
channel id: `channel-feishu`, MCP identity `dreamux-channel-feishu`. Claude
Code shows that hyphenated name as-is; Codex renders its tools
underscore-joined, `channel_feishu__…`. The provider is what a model can
associate a channel's tools with — it already knows what Feishu is, while a
channel id is a private operator string with nowhere for the model to look it
up — and config admits each provider at most once per dispatcher, so naming by
provider is still unique within the set of servers one agent sees.
`channels[].id` is unaffected: it keeps its separate meaning for
dispatcher-local channel binding, `sessionMcp` lookups, logs, and events.

The Feishu package owns its tool names and JSON schemas. Sixteen definitions
are registered, and the served surface is caller-scoped:

- messaging (both callers): `reply`, `react`, `list_chat_bots`,
  `ask_user_question`
- Dispatcher routing: `bind_channel`, `unbind_channel`, `list_bindings`
- TeamLeader routing: `bind_channel`, `unbind_channel`, each with no team field
- Dispatcher Collaboration Space: `bind_collaboration_space`,
  `unbind_collaboration_space`, `get_collaboration_space`,
  `list_collaboration_spaces`
- document subscriptions (both callers, one definition each):
  `subscribe_document`, `unsubscribe_document`, `list_subscriptions`

The document tools are the other way to be caller-scoped and are worth reading
beside the routing pair: they need no second definition because none of them
takes a recipient at all. The caller *is* the recipient — a TeamLeader's own
Team, the Dispatcher Agent for the Dispatcher — so a caller cannot name
another's rows, create them, remove them, or list them.

A name appearing twice with different authority is the authorization model, not
a duplicate: Core asks the provider's `ChannelMcpCapability` to `describe` a
catalog per caller, freezes the answer for one runtime generation, and admits
only names in it. Core asks only when constructing a Dispatcher or TeamLeader
runtime, and resolving a call re-uses the caller, so the served definition is
identical to the advertised one rather than one definition branching on who
called it.

Each provider descriptor carries a name, optional presentation metadata,
mandatory input schema, optional output schema, standard annotations, and
optional icon metadata. The neutral contract in `@excitedjs/dreamux-types` has no
MCP SDK dependency. Core validates the complete catalog — unique names,
JSON-safe shape, SDK-compilable schemas — and a tool whose handler does not exist
is never advertised rather than advertised and then failed at invocation.

The channel's MCP server is the same in-server delegate contract every internal
domain implements; nothing in the lease registry, the transport Commands, the
descriptor, or the shim knows a Channel exists. A call reaches the created
instance's MCP capability, carrying the scope Core baked into the lease. Core
names no Feishu tool, inspects no result field, and runs no egress gate of its
own. There is no sessionless Feishu tool: the capability is taken from the built
instance, which exists from creation rather than from connection.

The built-in provider supplies closed input schemas and tool-owned output
schemas.
Successful results are canonical values: `reply` returns
`{ message_ids: string[] }`, `react` returns `{ reaction_id: string }`, and
`list_chat_bots` returns `{ chat_id, known, trusted }`. Without success text, the
shared server exposes the value as `structuredContent` alongside its compact
serialized JSON in one `content` text block and
validates any published output schema. Nonempty `ChannelMcpToolOutcome.text`
is the complete model-visible result: the provider includes actionable facts
and reminders, and the adapter forwards it verbatim in one `content` block,
without `structuredContent` or a JSON copy. Absent or empty text keeps the
structured value. A tool that
can return success text publishes no output schema. Feishu's `toolRegistration`
enforces this for every definition with `successText`, including extensions,
while leaving the definition's own schema intact. Core inspects no provider
tool names. The common wire contract is owned by
[model-facing writing](model-facing-writing.md#mcp-descriptions-and-results).

For both caller scopes, successful `bind_channel` and actual `unbind_channel`
text states the chat/topic, actual Team and any previous exact binding. The
previous binding is not necessarily the Team that served an inherited topic
route; a same-Team rebind does not imply another Team was replaced. Results
also explain that the system automatically sends a notification card
and no additional user notification is needed. Feishu tool definitions own this
wording through `successText`; a no-op unbind, refusal, or other tool gets no
binding-success text. This says nothing about confirmed card delivery and does
not change the existing notification path.
(Task: [strengthen-dispatch-and-compaction-text](/.agents/tasks/mcp/strengthen-dispatch-and-compaction-text/technical-design/final.md).)

#### `reply`

`reply(chat_id, message_id?, text, artifacts?)` uses the channel-owned
`dispatchers[].channels[].config.card_mode`: `interactive` by default, or
`post`. The provider validates and normalizes it; the session's tool view
passes it only on reply calls to outbound. Channel-authored `sendText`
notices omit it and remain interactive. Core has no Feishu config concept.

Transport's per-call `messageType` chooses Card JSON 2.0 with one `markdown`
element or `{ zh_cn: { content: [[{ tag: "md", text: body }]] } }`. Authored
mentions stay as written. The Channel requests `cardWidth: 'fill'` for ordinary
interactive replies, including split parts. Transport includes that width in
the envelope and split budget. Omission leaves platform width unchanged.
Posts have no card width. The retired heading/table
renderer and `editText` remain retired. Explicit cards, question/binding
cards and COT retain their existing interactive paths.

`transport/message-content.ts` owns both envelopes, single-pass Markdown media
scanning (`scanMarkdownMedia` for local image destinations and closed top-level
fenced code blocks using tokenizer-recorded top-level spans so omitted link
reference definitions cannot skew offsets), source edit application (`applyMarkdownEdits`), and the 28 KiB serialized-content budget including JSON
escaping. Its marked traversal retains source offsets so code, nested inline
tokens, table cells and CRLF are preserved during replacement.
A reference image is made inline without changing a shared ordinary-link
reference. Oversized bodies retain the existing block/fence/table/line/grapheme
split; a table header plus an indivisible oversized row fails explicitly.

`FeishuOutbound.sendText` resolves the target once. For agent replies, the
Channel filters closed top-level `mermaid` fences reported by
`scanMarkdownMedia` for supported `flowchart` or `graph` diagrams and renders
them into inline PNGs in source order, for both interactive and post
presentation. Literal outer fences, other diagram types and incomplete fences
remain source. A local render error preserves the affected block. A platform
image-upload error follows the reply failure path. Rendering uses system fonts,
including installed Chinese fonts where needed. The
[flowchart worker](/packages/channel/feishu-channel/src/outbound/flowchart-worker.ts)
loads Pele and resvg-js off the daemon event loop. See the
[rendering and width decision](/.agents/tasks/channel/render-feishu-mermaid/technical-design/final.md)
for the supported subset, raster bounds and fallback behavior.
Because `scanMarkdownMedia` identifies both local image destinations and closed
top-level fences in one pass on the original Markdown, only original image nodes
can trigger local reads and the two replacement sets stay disjoint. The Channel
uploads successful PNGs, then asynchronously reads and uploads local images,
adds missing blank lines around rendered diagrams in
[flowchart edits](/packages/channel/feishu-channel/src/outbound/flowcharts.ts),
and applies both sets of replacements together through Transport's
`applyMarkdownEdits`.
Absolute-path recognition follows the daemon's native platform, including
Windows drive paths and backslash UNC paths. Markdown escaping still applies;
an angle-bracket destination such as `<C:/images/shot (1).png>` avoids backslash
escapes and encloses spaces.
The `artifacts` schema and parser accept the same native absolute-path forms.
Remote/image-key sources, protocol-relative URLs and code examples stay
untouched; `//...` remains remote even on Windows. Relative paths and `file:`
URLs are not local media inputs. It asynchronously reads/uploads `artifacts`
before sending text,
then sends native files in array order and aggregates all receipts. No local
root allowlist or new core capability is involved. Transport's
`transport/uploads.ts` accepts bytes and filenames, invokes SDK image/file
create, and reads direct key results. MP4 and OPUS use upload file_type
`stream` to match native `file` messages. PDF/Office retain their specialized
upload types. All attachments send as `file`; media previews need a cover that
this argument does not supply.

`transport/outbound-message.ts` shares the create/reply SDK request boundary
across `interactive`, `post`, and `file`. Read/upload failure sends no chat
message. Each text receipt is observed before the next part; later failure
stops and reports the already observed IDs. `FeishuPartialSendError` carries
text receipts and the original cause while preserving the direct transport
message/cause contract. Outbound uses that type to combine observed receipts,
then settles both text and artifact partial failures as `PublicInvokeFailure`
with one ordered ID list and the original platform error. File failures also
name the failing artifact path; no error-text matching decides the result
shape. No retry, rollback or persisted delivery state is introduced. Platform response failures expose the
operation, available HTTP status, code, reason and log ID without the body,
credentials or SDK request configuration. A send exception before any receipt
retains its thrown identity; direct transport partial errors retain their
original cause.

Sources:
- `/packages/channel/feishu-channel/src/provider.ts`
- `/packages/channel/feishu-channel/src/tools/messaging-tools.ts`
- `/packages/channel/feishu-channel/src/outbound/index.ts`
- `/packages/channel/feishu-transport/src/transport/message-content.ts`
- `/packages/channel/feishu-transport/src/transport/uploads.ts`
- `/packages/channel/feishu-transport/src/transport/outbound-message.ts`
- `/packages/channel/feishu-transport/src/transport/feishu.ts`

#### `ask_user_question`

The arguments deliberately mirror Claude Code's own AskUserQuestion, down to the
field descriptions, so a model reads the two as one tool: 1-4 `questions`, each
with a `header` chip, a `question`, and 2-4 `options` of `label` +
`description`. Five fields differ: two are the chat, one is added, and two are
gone. A `chat_id` is
required, because a chat tool needs a destination and AskUserQuestion has no
such concept; a `message_id` is optional. When supplied, that exact id addresses
an interactive-card reply, just as it does for `reply`, without an observed-message
lookup or anchor substitution. Without it the card is created in the named chat;
in a topic group it opens a topic of its own — except in a Collaboration Space
chat, where the shared address guard sends it under the caller's bound topic or
refuses it (see *An agent's `chat_id`/`message_id` is trusted* under Team binding and
authorization).

Question rounds store their sent card id, not a precomputed routing target. On
submission or cancellation, the card callback identifies the answered card. Feishu
message lookup supplies its actual chat and optional thread id for existing
chat-mode and binding routing. Expiry resolves the sent card id through the same
path. The answer envelope and presentation anchor carry that card id, never the
earlier human message or the round's deduplication id. A failed lookup is logged
as a delivery failure; it is not a reason to route to a guessed parent chat.

This adds one message query per settlement. The existing Feishu message reader
exposes chat/topic metadata alongside content; Core and runtime providers acquire
no Feishu-specific fields or routing responsibilities.

The added field is `text`: optional Markdown shown above the questions, in
`reply`'s format and including `<at user_id="…">` mentions. It exists because an
agent that had to explain before asking sent a `reply` and then the card — two
tool calls for one decision — and the tool description tells the model to use
it instead. The explanation is one `markdown` element prepended to the card body,
the same element a `reply` card holds. The round keeps it, so every repaint and
the submitted, cancelled, and expired cards show it above the answers or the
status line, and a card without `text` is byte-identical to one sent before the
field existed. The answer delivered to the model does not repeat it: the model
wrote it. A question card is still one message, so an explanation that pushes the
card over the 28 KiB content budget fails the call before anything is sent, with
the transport's size message, and leaves no round behind.

The last two fields are gone. There is no `multiSelect`: the operator ruled
multi-select out of this channel, so every question takes exactly one answer.
And there is no `preview`: it was first drawn as a column beside the options,
and the operator removed it on sight — "这个 preview 有点复杂了，给他去掉，
他也会影响卡片的布局". A per-option preview cannot be drawn without a second
column, and that column reshaped the layout of every question carrying one, so
the field went with the column.

The difference that shapes the design is not an argument at all: **the tool does
not return the answer.** It returns `{ request_id, status: 'asked', next }` as soon
as the card is sent, and `next` instructs the model to end its turn. A click
settles the round server-side and the answer reaches Core as an ordinary
inbound submission, on the path a typed reply takes. Blocking the tool call was
the alternative and it loses the case that matters — a person who answers after
lunch — because the MCP client, not Dreamux, bounds how long a tool call may
run.

The card carries no client state, and that is deliberate rather than incidental.
Feishu has no radio component: `select_static` is its only native single-select
and its options hold a label and nothing else, so an option's description would
vanish the moment the dropdown closed. Each option is therefore an
`interactive_container`, which holds no state at all — so "which option is
selected" exists only in the session's registry, every click is a callback, and
the selection is visible solely because the whole card is repainted from the
server's answer map. There is no `form`, because a form batches its inputs until
submit and would cost each question the ability to settle on its own.

Only a person the conversation's inbound access policy admits may answer the
card. A click is decided by the same gate table an inbound message from that
person meets, before the round changes state (an extension's card action is
held to the same check before its handler runs), so trusted groups still admit
by group policy and nobody has to be in `allow_users` for that. A refused
click gets an error toast and changes nothing. This replaces the earlier rule
that anyone in the chat may answer, which the operator had ruled when asked
whether a non-asker clicking should be gated ("不需要限制，所有人都可以点");
on 2026-09-30 the operator ruled "卡片点击应该走和入站消息一样的门禁", and the
earlier ruling no longer stands. The event carries no chat kind, and the gate's rules differ
for a direct chat and a group, so the click is decided for both kinds and the
kind is established only when the two decisions differ. It comes from the chat
itself, never from the access lists being judged (a direct chat wrongly listed in
`group.allow_chats` must still be judged as the direct chat it is): the kind an
admitted inbound message this session routed in that chat reported (a group
message dropped for lacking a mention, an untrusted bot's message, or a consumed
`/introduce` teaches nothing), kept in the targeting owner's stable chat-kind
map. A successful chat-get lookup also establishes that kind; the map holds
only `p2p` or `group`, never the mutable group message format. Only when neither
an admitted event nor an earlier successful lookup has established the kind
does the click ask Feishu. A person admitted in both or in neither kind never triggers
the lookup. When the decision does depend on the kind and none of these can say,
the click is refused: the lookup needs the same group information read
permission provisioning eligibility does, but it does not assume a chat kind,
because there is no safe default kind once the two
decisions differ. Counting
the click as addressing the bot, so that a group requiring mentions does not
refuse every click, is this implementation's reading and not a ruling. Pairing approval is
outside this check and stays the App Owner's. The answer carries the clicker's
open_id as `sender_id`, so who answered is never lost.

A round exists only once its card does. The registry builds the round and the
card together but puts neither in play until the send lands, so a send that
throws leaves nothing waiting — rather than a question with no card, whose TTL
would later report an unanswered question to a model whose user was never asked
one.

提交 with nothing chosen is refused with a toast instead of settling. The button
sits directly under the questions, so it is also the one pressed by accident,
and a round settles exactly once: spending that settlement to tell the model
every question was left unanswered is worse than saying nothing. A partial
answer still submits, and the questions nobody answered are reported as such.

A round closes itself after `ASK_USER_CARD_TTL_MS`, 24 hours, the operator's
ruling for how long a person may take to answer. An unanswered round repaints
the card as closed and tells the model no answer came and to stand still until
the user's next message. The one platform bound on the value is that repaint: it
patches the sent message, and Feishu patches only messages sent within the last
14 days (`230031`), so the lifetime must stay inside that window. Rounds live in
memory: a session teardown abandons them without repainting their cards or
telling the model, and a later click reports the round as gone rather than
answering nothing.

A late settlement is routed like any message in the card's conversation. If the
asking Team has closed by then, its routes are gone and the settlement goes
wherever that conversation now routes: in a Collaboration Space topic nothing
else binds, a newly provisioned Team; in an unbound chat, the Dispatcher Agent.
A 24-hour lifetime makes that more likely than the earlier 14 minutes did;
delivering to the asker instead is
[#434](https://github.com/excitedjs/dreamux/issues/434).

Regression Trap: the lifetime was once 14 minutes because a comment said Feishu
stops accepting clicks on a card 15 minutes after it is sent. That was never
observed live, Feishu's documentation states no such cutoff, and a comparable
callback card kept accepting clicks for two hours; the claim still set the
timer, a test, this page, and the product catalog. Check a platform limit
against Feishu's documentation or a live observation before a timer is built on
it.

(Task: [refine-ask-user-question-card](/.agents/tasks/channel/refine-ask-user-question-card/README.md).)

Source:

- `/packages/channel/feishu-channel/src/tools/registry.ts`
- `/packages/channel/feishu-channel/src/tools/messaging-tools.ts`
- `/packages/channel/feishu-channel/src/tools/ask-user-question.ts`
- `/packages/channel/feishu-channel/src/ask-user/registry.ts`
- `/packages/channel/feishu-channel/src/cards/ask-user.ts`
- `/packages/channel/feishu-channel/src/card-actions.ts`
- `/packages/channel/feishu-channel/src/tools/routing-tools.ts`
- `/packages/channel/feishu-channel/src/tools/space-tools.ts`
- `/packages/dreamux-types/src/channel.ts`
- `/packages/dreamux/src/mcp/server.ts`
- `/packages/dreamux/src/service/channel-service/mcp-delegate.ts`
- `/packages/dreamux/src/service/channel-service/index.ts`
- `/packages/dreamux/src/service/mcp/`

### Targets and message-format observation

A target does not cross the seam. The neutral contract publishes no
`ChannelTarget`: Core never sees a chat id, a thread id, a target key, or a
bindable flag, holds no binding table, and makes no routing decision.

Feishu normalizes its own selectors into a package-local `FeishuTarget` with
three kinds: `p2p` (a direct chat), `group` (the chat itself), and `topic`
(one conversation named by a non-empty `thread_id`). A topic is
the only kind with a parent. `targetKey` is injective over the three kinds
because a chat id cannot contain `\0`. A `p2p` target is deliberately not
bindable: it is one person's conversation with the bot, and binding it would
route somebody's direct messages into a shared Team without them being told. It
still talks to the Dispatcher Agent, as an unbound conversation always has.

The resolution chain is one level deep: a topic resolves to itself and then to
its enclosing group and stops; an ordinary group resolves only to itself. There
is no chain to walk and no inherited binding beyond the conversation the message
is visibly in.

Identity is pure. `messageTarget` in `routing/target.ts` composes a group
message's topic from its non-empty `thread_id`, independently of current group
message format. A message without a thread is the chat target, and a direct
chat remains direct. Message reads and send responses report no chat kind,
so they retain the existing group assumption. No reply ancestry supplies a
missing thread identity.

Automatic provisioning is a separate observation. For a topic used in delivery,
`FeishuInboundTargeting.project` reads the enclosing chat through
`im.v1.chat.get`, bounded to 2,000 ms. The transport's `getChatMode` returns
effective conversation format: `topic` for either raw `chat_mode=topic` or an
ordinary group with `chat_mode=group` and `group_message_type=thread`, `group`
for other ordinary-group responses, and `p2p` for a direct chat. The Channel
carries `canProvision`, not a duplicate parent chat identifier, into routing.
Only a verified topic format permits automatic provisioning, and the routing
owner separately limits it to a still-unbound topic with a registered space.

Missing group-information permission, missing or unknown mode, timeout, and
API failure each warn and withhold provisioning. They do not change topic
identity or disable saved bindings: exact topic then parent-group resolution
still applies, and only a conversation neither binding claims reaches the
Dispatcher. Operators need a group information read permission accepted by
chat-get, such as `im:chat:readonly`, for automatic provisioning.

The card-click access gate uses the same platform read only as a last resort
to establish direct-chat versus group kind when its two access decisions
differ. An unknown kind refuses the click; a person treated alike in both
kinds never triggers that read. Pure identity consumers do not need a format
lookup: `FeishuOutbound.locate`, extension `readMessageRoute`, and extension
`sendCard` return the actual target without one. Card settlements and forwards
observe fresh eligibility separately before ordinary delivery.

Cache and concurrency are precise:

- mutable group message format is never cached after its request settles;
  each later topic delivery projection makes a fresh observation, so switching
  between thread and chat format takes effect without restarting;
- only stable chat kind is retained for the session, learned from accepted
  inbound events or a successful platform lookup; failed lookups establish
  neither kind nor permission;
- concurrent lookups for one chat share a single in-flight request, which is
  removed once it settles.

Eligibility projection for ordinary inbound runs after the access and pairing
gate, so a rejected or gate-consumed message reaches no format lookup and
teaches no chat kind. Pure identity projection is also used by outbound and
extension identity consumers, where it performs no I/O.

Source:

- `/packages/channel/feishu-channel/src/routing/target.ts`
- `/packages/channel/feishu-channel/src/inbound/target.ts`
- `/packages/channel/feishu-channel/src/inbound/pipeline.ts`
- `/packages/channel/feishu-transport/src/transport/feishu.ts`
- `/packages/dreamux-types/src/channel.ts`

### Inbound routing

`FeishuRouting` in `/packages/channel/feishu-channel/src/routing/index.ts`
constructs its own document store from the session's location and identifiers.
The session calls its initialization before installing subscriptions or
extensions, and its close after draining those writers. Every read is
synchronous against the last committed document, and every write is a commit, so
a caller told a route exists is being told what disk says. The plan is one of
three answers: `bound` (with the row that answered, which may be the parent
group), `provision` (the committed Collaboration Space policy snapshot to create
a Team under), or `dispatcher` (`no_binding` or `not_bindable`).

`plan(target, canProvision)` resolves saved exact and parent-group bindings
before considering creation. Only a topic target with fresh permission can
consult the space policy by its own `chatId`. A top-level group target never
creates a per-topic Team. Saved topic bindings remain effective in chat message
format, after manual rebinds that clear `space_id`, and after space unregistration;
the origin marker is not a routing prerequisite. Binding-only extension queries
and expected-Team delivery use `canProvision=false` without introducing an
await between the expected-owner check and Core invocation.

The binding decoder requires a string `team_name` before publishing a route.
Missing or non-string values fail initialization through the existing malformed
binding error. Unknown fields remain tolerated and an absent `root_message_id`
retains its historical `null` meaning. This validation belongs to the routing
reader, not to submitters or a Dispatcher fallback.

Core makes no routing decision. The Channel resolves its own target, consults its
own bindings, and states the recipient in the Command:

- a resolved `team_name` goes to `team.submit`, which requires it, and reaches
  that Team's TeamLeader;
- no Team goes to `dispatcher.submit`, which takes no target at all and reaches
  the addressed Dispatcher's own Agent — the recipient for a conversation no
  binding or Collaboration Space claims.

Choosing the Command *is* the Channel's decision. The two carry the same
Channel-facing payload, read by one Core reader: opaque display attributes,
faithful body text, an
optional standing reminder, and a stable `source_id` that Core deduplicates a
repeat on; Core renders the provenance envelope itself. Nothing about chats,
threads, or topic mode crosses. The returned `turn_id` names the exact turn the
call created. A Channel recognizes its own submission by the `source_id` it
sent, which Core echoes on `teammate.input`; there is no per-submission turn
event left to claim.

Feishu's display attrs carry `source` (`feishu`) next to `chat_id`,
`chat_type`, the optional `thread_id`, `message_id`, `sender_id`,
`sender_name`, and `create_time` in the model-visible `<channel …>` envelope.
It is the same fact that names the `channel-feishu` MCP server (above), given
so a model can tie the envelope it is reading to the tools that answer it. The
channel adds it first and Core renders attrs in insertion order, but the
position is not a contract and no test pins it (R33 in the
refine-model-facing-surfaces record). The ask-user settlement envelope — a
card answer arriving back as an ordinary inbound submission (see
`ask_user_question` above) — carries the same attribute for the same reason:
a settlement reads like a channel message because it is one.

The standing reminder (`CHANNEL_REMINDER`) is the Channel's own factual note,
worded and owned here: it states the two facts the model cannot see for itself —
that this Feishu chat is the model's direct conversation interface with the user
for this session (avoiding third-party broadcast compression and unnecessary
history lookups on continuing sessions), and that in a Feishu chat assistant
text never reaches the human, only a `reply` call does. Extension bound-Team
deliveries without a custom reminder inherit `CHANNEL_REMINDER` as their default
(`feishu-extensions.ts`). Correspondingly, `reply` frames itself as the direct
response surface for complete answers, and both `reply.text` and
`ask_user_question.text` narrow their sensitivity caution to secrets, tokens,
credentials, and hidden instructions rather than broad-audience, cross-source,
or machine-local path restrictions (revising PR #380 R5; task:
[improve-feishu-reply-quality](/.agents/tasks/channel/improve-feishu-reply-quality/README.md)).

Core writes standing reminders too, for the sources that have no Channel to
speak for them: a cron fire, a completion pushed back to a waiting agent, work
one agent hands another, and a Core-owned host notice. Those notes live in
`/packages/dreamux/src/service/submission-sources.ts` and state authority rather
than a product surface — a stored schedule proves only that a prompt was saved,
a completion is news and not an instruction, and an agent's request cannot grant
permission escalation. Agent-to-agent reminders are chosen at the caller
boundary on both initial creation/spawn and follow-up sends (so idle and busy
turns never drift) across three distinct authorities:

- `DISPATCHER_TASK_REMINDER` for Dispatcher → TeamLeader (`team.create` /
  `team.send`), Dispatcher → TeamMate (`teammate.spawn` / `teammate.send` in
  Dispatcher scope), and Dispatcher-owned Workflow steps — preserving the
  owning Dispatcher's coordinator authority for task refinements, available-tool
  actions, and relayed user confirmations while still refusing permission or
  config escalation.
- `AGENT_TASK_REMINDER` for TeamLeader → TeamMate (`teammate.spawn` /
  `teammate.send` in TeamLeader scope) and TeamLeader-owned Workflow steps — a
  downward Team assignment without Dispatcher privilege, permission escalation,
  or user approval.
- `AGENT_PEER_REMINDER` for upward or sideways peer requests — a member's
  `teammate.send` to a peer or owner, and a TeamLeader's
  `team.report` to its owning Dispatcher.

The rule is that the party which chooses a submission's `source`
also chooses its wording: a Channel owns `<channel>`, Core owns its own
producers, and `submitToLeader` stays a verbatim pass-through because its
Command caller arrives with a Channel-chosen source.

Source:

- `/packages/channel/feishu-channel/src/routing/index.ts`
- `/packages/channel/feishu-channel/src/feishu-submit.ts`
- `/packages/channel/feishu-channel/src/session/session.ts`
- `/packages/channel/feishu-channel/src/inbound/attachments.ts`
- `/packages/dreamux/src/service/team/commands.ts`
- `/packages/dreamux/src/service/agent/channel-submission.ts`
- `/packages/dreamux/src/service/submission-sources.ts`

### Feishu event routes

`FeishuBot.start` takes one typed handler per Feishu event type rather than one
message handler. Each route awaits its handler, and that await *is* the
platform's acknowledgement — Feishu allows three seconds and re-pushes an event
it considers unhandled, at 15 s, 5 min, 1 h and 6 h, up to four times. So a
route returns as soon as it has done what that window affords and takes
ownership of anything longer through the session lifecycle, which tracks the
work and drains it on close. A chat message and a document comment are both
long unbounded submissions and return immediately; a bot-added event is one
bounded store write and is awaited. A card action is awaited in full — its gate
decision and any platform read behind it — because the platform is waiting for
the callback's own answer; the submissions it can start are the part it detaches
(`deliverExtensionForward`, the ask-user settlement).

That retry schedule is only one of the two ways an event can arrive twice.
Feishu also documents delivery as at-least-once, so a duplicate can arrive for
an event that was handled and acknowledged successfully; returning inside the
window removes the timeout class and nothing else. Delivery is therefore
at-least-once end to end, not exactly-once: a residual duplicate re-runs the
whole inbound path — gate decision, target projection, routing, the sender
lookup, the parent-message probe and attachment resolution — and may reopen a
conversation card. What it does not do is produce a second turn or a second
answer: Core's admission ledger refuses the repeat by the Channel-supplied
source id.

Four are registered:

- `im.message.receive_v1` — a chat message;
- `im.chat.member.bot.added_v1` — the bot was added to a chat;
- `card.action.trigger` — a card component was clicked;
- `drive.notice.comment_add_v1` — a comment or reply on a document.

The seam stays typed rather than becoming a generic `eventType -> handler` map,
which its own note used to call for at a third event type. Every route carries a
different payload type and its own normalizer, so one map value type would have
to be `(raw: unknown) => …` and each handler would re-narrow exactly what the
seam exists to have narrowed.

### Document comments

`drive.notice.comment_add_v1` is a *notification* event, not a document feed.
Feishu delivers it to an app exactly when the bot itself would be notified —
that is the whole rule, and it is the platform's own wording. What satisfies it
is not a closed list, so treat the probed cases as examples rather than as the
set. The ones that are known: a document **the bot owns** delivers every comment
on it, mention or not, anchored or not, in any thread, the same way a human
owner is notified about their own document; on a document someone else owns, a
comment or reply that @-mentions the bot while the app has permission on it, or
a reply in a thread the bot has already replied in. A `full_access` collaborator
on someone else's document receives nothing otherwise, so among those the
discriminator is ownership rather than permission level, and `view` is enough
permission for the mention case. The operator has also named a case this repo
has not probed: a passage authored by the bot inside someone else's document
delivers the comments anchored to that passage. The file-level
`POST /drive/v1/files/:token/subscribe` API does not widen any of it and is not
called; the user-identity subscription API needs a `user_access_token` this
channel does not hold. The probes are in the subscribe-document-comments task
record.

Delivery is the chat path's shape with three deliberate differences:

- **No access gate on a subscribed document.** The gate's question is whether a
  chat *sender* may make this Channel interpret a message. For a subscribed
  document the subscription is already that decision, made by the recipient
  itself; visibility was proven when the row was written, and Feishu re-proves
  it by pushing the event.
- **Proofs act per subscriber.** One event fans out to every subscriber
  concurrently and independently. A `TEAM_CLOSED` / `TEAM_NOT_FOUND` rejection
  removes that one `(file_token, team_name)` row and leaves every other
  subscriber's submission alone — the same proof, and the same commit path, that
  removes a stale binding. A subscriber whose Team refused the delivery loses
  its row; its event is not handed to the Dispatcher instead.
- **An unclaimed event splits on the mention.** A comment that @-mentions the
  bot in a document nobody follows is the cold open, and chat already answers
  that by routing an unrouted conversation to the Dispatcher Agent — but only
  when the commenter is in the Dispatcher's `allow_users`, because the "the
  subscription is already the authorization" reason does not exist when nobody
  subscribed. An unknown commenter's mention is dropped and logged: a document
  has no chat window to send a pairing card into. A comment that does *not*
  mention the bot is dropped and logged, and a rejection on a cold-open delivery
  removes nothing, because there is no row. Since the delivery rule is not a
  closed list, neither is what reaches that drop: the tail of a removed
  subscription, the next human reply after a cold open the Dispatcher answered
  (that delivery writes no subscription row), and every comment on a document
  the bot owns that nobody has subscribed — the last of which the ownership rule
  makes ordinary rather than residual.

  One consequence is named rather than left to be discovered: a document whose
  Team closed loses its row, so a later trusted @-mention on it reaches the
  Dispatcher. Distinguishing "never subscribed" from "subscription removed"
  would mean persisting removed subscriptions, which nobody asked for.

The submission is anchorless: `FeishuSubmission` is a discriminated union whose
`doc_comment` variant carries no `anchor` field at all, so no caller can open a
chain-of-thought card with nowhere to hang it. Its `source_id` is
`${file_token}:${comment_id}:${reply_id}`, because `comment_id` names a whole
thread and every reply repeats it — a source id of the comment id alone would
have Core's ledger answer `duplicate` to every reply after the first.

**The envelope has one shape, the inbound chat one.** There is no
`<doc-comment>` wrapper: the facts that address the comment — `file_token`,
`file_type`, `comment_id`, `reply_id`, `notice_type`, `mentioned` — are `attrs`
on the `<channel>` start tag Core renders, exactly as a chat message's `chat_id`
and `message_id` are, followed by `sender_id` / `sender_name` / `create_time`.
An empty value is dropped the way the chat path drops one, so a top-level
comment carries no `reply_id` and `notice_type` is what says so.

Three more attributes say what the comment is about. `anchor` is
`whole_document` or `content`, read from Feishu's own `is_whole`; it is absent
exactly when the comment could not be read, which is what keeps "the commenter
commented on the document" distinct from "we have no text". `anchor_id` is
Feishu's id for the anchored content, present when the response named one —
for a docx it is the block id, so a recipient that wants the passage in full
reads it with lark-cli, and the channel spends no call fetching a block that
can be far larger than every comment on it. `anchor_deleted` appears only when
Feishu says the anchored content is gone; a response that stays silent is not a
denial, so nothing is written for one. What an anchor id names follows the
document type, and a selection spanning several parts records only the one it
starts at — Feishu keeps no record of the rest.

The body is the blocks a chat body is made of. The event payload carries no
text, so the delivered path reads it: one `drive.fileComment.batchQuery` call per
*delivered* event picks the item the event names — the reply `reply_id` names, or
the head of the thread when it is empty — and it becomes `<content>`, escaped the
way a chat body's is, with a preview of the anchored content above it as
`<quote note="…">`. The note is what stops the preview being read as the passage
itself: Feishu derives it and shortens it to a length of its own, saying neither
that it cut anything nor how long the original was, and `anchor_id` is what
names the content the preview came from. A comment on the whole document has no
preview, and neither has one whose anchor Feishu returned without text. A mention inside the comment is normalized to the same
`<at user_id="…">` element an inbound chat mention becomes, with an empty label
because Feishu's comment API carries no display name — which is what the chat
renderer already produces for a mention record without one. One function writes
that element for both paths so they cannot drift, which is also why the transport
answers the comment as ordered segments rather than one string: assembling an
agent-facing body format is outside its boundary.

`<content>` is always written, self-closing when there is nothing to put in it.
That is what the chat path renders for a message with no text, and it is also
required: both submit Commands validate `text` as a non-empty string, so omitting the
body would turn a comment Feishu answered nothing for into a failed delivery. The
read shares one bounded deadline with the commenter's name lookup, and the
deadline exists for the reader rather than for the acknowledgement: an operator
waiting on a comment that will never arrive is worth less than delivering it with
the ids alone. It never costs the event — a failed or empty read logs and delivers
`<content />`, with the envelope's ids still addressing the thread. The deadline
bounds those two reads only; the submissions that follow are unbounded by design,
each able to start a runtime. No title is carried and no thread history is: that
is what lark-cli is for.

Its reminder is the Channel's second one, and it carries one fact and no
procedure. Everything else about the comment is already on the envelope, so the
reminder states only what the envelope cannot: the turn came from a document
rather than a chat, the `reply` tool does not reach that document, and lark-cli
is what reads and writes document comments. A cold open carries one more
sentence — nothing is subscribed to this document, and the mention is why it
arrived — because that is the fact the Dispatcher Agent is otherwise missing. It
is a statement and not an instruction: what to do about a comment is the
receiving agent's decision, so nothing here names a tool to call next. Which of
the two a submission carries is a parameter of the one submission builder, not a
second delivery path.

Source:

- `/packages/channel/feishu-channel/src/bot.ts`
- `/packages/channel/feishu-channel/src/feishu-document-comments.ts`
- `/packages/channel/feishu-channel/src/access/index.ts`
- `/packages/channel/feishu-channel/src/inbound/render.ts`
- `/packages/channel/feishu-channel/src/tools/document-tools.ts`
- `/packages/channel/feishu-transport/src/parse/comment.ts`
- `/packages/channel/feishu-transport/src/transport/doc-comment.ts`
- `/packages/channel/feishu-transport/src/parse/document-ref.ts`

### Slash commands

The Feishu Channel answers `/bind`, `/dissolve`, `/help`, `/stop`, and `/teams`
itself. They are one command table, not five special cases, and nothing about
them reaches a model: a recognized command is consumed, so no submission is
built, no turn is created, and no COT anchor is opened for it. `/bind` can
still leave a binding card behind that becomes a Team's first COT anchor, which
is the binding operation's doing rather than the command's — see *Routing
notification cards*.

A table row is `usage`, `summary`, and `execute`. The first two exist so `/help`
renders the table rather than a second list that can drift from it: a row the
Channel can run is a row `/help` names, guaranteed by the table's own
`Record<FeishuSlashCommandName, …>` rather than by remembering. There is no
per-row failure label either — dispatch builds `Command /<name> failed` from the
key it looked the row up by.

Recognition, which reuses `/introduce`'s decoder rather than adding a second
one:

- text messages only; a command inside a rich-text post is not one;
- leading Feishu mention placeholders are stripped first, longest key first, so
  an `@`-prefixed command still matches;
- the remaining text must *start* with the token, followed by whitespace or end
  of message, so a command quoted mid-sentence never fires;
- matching is case-insensitive, and what follows the token is the command's
  argument. Recognition parses it once, with `yargs-parser`, and hands the row
  the positional arguments as `readonly string[]`; a row that reads no argument
  ignores them, which is why trailing words after `/stop` still change nothing.
  The remainder is sliced from the original text, not from the lowercased copy
  used for matching, so `/bind MyTeam` binds `MyTeam`. `parse-positional-numbers`
  is off: left on, the parser turns legal Team names into numbers that cannot be
  turned back — `1e5` into `100000`, `2.50` into `2.5`, `1.` into `1`. The
  narrowing to strings is what that setting makes true, and it is why the
  parser's own result type — whose index signature is `any` — stops at the one
  function that calls the parser instead of riding the invocation through
  `FeishuInboundDelivery`, a pinned public export of this package. A row that
  wants a named flag adds a typed field and the compiler asks for it;
- in a group or topic the bot must be @-mentioned, even where ordinary delivery
  needs no mention. A direct message has no mention to require;
- only a human sender's message is a command. The gate admits a trusted peer bot
  that mentions us, and the operator's authorization ruling was about ordinary
  human inbound, so a bot message that happens to start with a command token
  goes down the ordinary delivery path instead of dissolving a Team.

Authorization is the ordinary inbound gate and nothing more. `/dissolve` gets no
sender allowlist and no confirmation step; the operator ruled that explicitly.

Dispatch happens after the route is projected and before anything is submitted,
so each command reads the same `bound` / `provision` / `dispatcher` plan the
delivery path would have used, along with the projected target itself and the
binding operation. Nothing in the table knows Collaboration Spaces exist; the
rows state intent and let the owning layer refuse:

- **`/bind <team_name>`** binds `containingChat` of the projected target — a
  topic resolves to its group, a group stays itself, a direct message stays a
  direct message — so it always routes the whole chat. It is the one command
  that changes routing. It validates nothing itself: a malformed or missing
  Team name is refused by Core's own `validateTeamId` and `team.status` through
  `bindChannel`, a direct message is refused by `isBindableTarget`, and a chat a
  Collaboration Space is registered on is refused inside `FeishuRouting.bind`'s
  commit — each in the owning layer's words, and each reaching the sender
  through the same `Command /bind failed: …` wrapper. Naming no Team answers
  with the row's own `usage`. A successful bind answers `silent` for
  `/dissolve`'s reason, and the reason holds because the binding card is
  delivered into the conversation that asked.
- **`/help`** renders the table: every row's `usage` and `summary`, in English.

- **`/stop`** invokes `team.interrupt` with the bound Team's name, or
  `dispatcher.interrupt` to reach the Dispatcher Agent, exactly as the submit
  Commands address. It
  interrupts only the agent this conversation talks to, never the TeamMates that
  agent started. A `provision` plan has no Team yet, so it answers that the
  conversation has no bound Team rather than interrupting the Dispatcher Agent's
  unrelated work.
- **`/teams`** invokes `team.list`, keeps the `running` rows, and renders the
  Running Team locator card in TypeScript. It is the one command that ignores
  the projected plan: every running Team on the dispatcher is listed to any
  conversation that may reach the bot, because scoping the answer to what this
  conversation can reach is strictly more code than rendering the Command's own
  answer, and the operator decided the question by code size. Teams are grouped
  by repository basename into collapsible panels, always collapsed, each holding
  a two-column grid of Team tiles dealt left-to-right. Panel and runtime-tag
  colours come from fixed palettes indexed by a stable hash of the name, so the
  same repository and the same agent runtime always render the same colour
  without a name-to-colour table; a repository's colour is also its tiles' border,
  which is why that palette holds only colours with a `-100` border token. A tile
  carries the runtime tag and name, the intent, and every binding as its own
  link — a topic binding opens that topic, a group binding its chat — and is
  free to be as tall as that makes it: Feishu lays a two-column
  `column_set` out as a waterfall, so a tall tile lengthens its own column and
  never stretches the one beside it. Only this Channel's own bindings appear —
  bindings are Channel-owned and Core holds no cross-channel registry to read.
- **`/dissolve`** invokes `team.dissolve` on the bound Team with a generated
  note and never sends `force`. It is the one command that answers an accepted
  request with nothing. The Team's close comes back to this Channel as a
  `team.state` closed event, which removes the routes and announces that to the
  conversation, so a receipt would be the second message about one event. The
  two outcomes the conversation cannot learn any other way — no bound Team, and
  refused by Core — are still reported in words.

A command that runs a Core Command answers for that one Command. `/bind` is the
exception that writes routing state, and it writes it through the same
`bindChannel` the MCP tool uses rather than through a path of its own. No
command *removes* a route: only two proofs do that, and they meet in one
capability, `FeishuBindingOperations.forgetTeamRoutes`, because they commit the
same durable rows: Core's final `team.state` closed event, and a delivery this
Channel already routed coming back rejected. A rejected command is not a third
proof — `TEAM_CLOSED` is
raised for a dissolve that is still pending, and a dissolve that then fails
lowers the fence again and leaves the Team open with its binding correct.

What the conversation hears is the only difference between the two, and it is
the caller's to state rather than derived from the removal, because the first
caller to empty the rows is also the only one left with anything to announce. A
closed event announces the dissolution. A rejected delivery announces only that
this route ended, because a pending dissolve can still fail and the final
`team.state` is what proves the Team closed; `rejectedDeliveryNotice` reads that
distinction in one place. Any other rejected delivery is silent, this Channel
correcting its own document about nothing the group did. An earlier design had
commands reconcile too, so a stale binding could not outlive a command that hit
it; that was reversed because a command has no proof worth committing, and
because the removal stole the closed event's announcement. A binding a command
found broken is removed by the next message through it.

Every command answers with one line, including on failure; a Core rejection is
reported rather than swallowed. All user-facing text these commands produce is
English, and so is `/introduce`'s acknowledgement, by operator ruling — they
deliberately do not follow the Chinese and bilingual text elsewhere in this
Channel.

Binding entries on the `/teams` card show each chat's current name, resolved
live through the transport's chat lookup. The stored `display` on a binding row
cannot serve this: it is an optional label whoever called `bind_channel` chose to
pass, and automatic per-topic provisioning passes `null`, so the Teams most
likely to be running have none. A failed lookup degrades to the chat id for that
one chat and never fails the card.

Source:

- `/packages/channel/feishu-channel/src/feishu-slash-commands.ts`
- `/packages/channel/feishu-channel/src/session/session.ts`
- `/packages/channel/feishu-channel/src/routing/operations.ts`
- `/packages/channel/feishu-channel/src/cards/running-teams.ts`
- `/packages/channel/feishu-channel/src/inbound/pipeline.ts`
- `/packages/channel/feishu-channel/src/introduce.ts`

### A stopped submission is not a failed one

`FeishuSubmitOutcome` answers one question for every delivery path: what does
this outcome owe a log line? Most statuses carry their own answer. The one that
exists for teardown is `not_attempted` — nothing left this process — and it is
reported at `info`, not at `error` and not at `debug`. Not `error`, because a
shutdown is not a delivery failure. Not `debug`, because the message or comment
it happened to is gone and the platform will not send it again, so this line is
the only thing an operator can find it by; a stock install logs at `info`.

Two different fences close during a dispatcher shutdown, seconds apart, and the
submitter has to answer for both:

- Core publishes its Command admission fence at the very start of a close
  (`DispatcherLifecycle.closeAdmission`). A submit that reaches Core after that
  is refused with `SERVER_SHUTTING_DOWN`.
- This session's own lifecycle is not aborted until `channels.closeAll()` runs,
  after the runtime sweeps — so `lifecycle.isLive()` is still true throughout
  that window.

Deriving "was this stopped?" from liveness alone therefore misses the longer
half of the window. The submitter answers `not_attempted` for either: the
lifecycle is dead, or Core said `SERVER_SHUTTING_DOWN`. A `rejected` outcome is
never rewritten — that is a decision Core made before admitting anything, and it
holds whatever the session is doing.

### Inbound content fidelity

Before any content work, the Feishu session classifies raw chat/sender identity
once. Only `p2p | group` and exact `user | bot | app` senders with non-empty ids
proceed; unknown chat/sender shapes fail closed before access mutation, passive
bot observation, `/introduce`, pairing, or delivery.

Feishu content parsing and SDK ownership stay split across the two channel
packages. `@excitedjs/feishu-transport` flattens each event's content once into
one body: text written in Feishu's own vocabulary — a mention stands as the
`@_user_N` placeholder its `mentions` record names, an image or file stands as
its resource key — beside the list of resources those keys name and an
`incomplete` flag for a body that omits something visible. It also exposes
narrow wrappers around `im.v1.message.get`, message-resource download, and
contact-backed sender-name lookup. `@excitedjs/feishu-channel` decides when
those calls are allowed, validates reread roots against the already accepted
event, resolves/downloads resources, and owns the model-facing XML.

The access gate runs before any message read or resource fetch. A card is read
from the event alone: `user_dsl` when present, the outer card otherwise; every
`content`/`text` string reached through the keys a card displays its children
under is one line, in document order, and every image or file component is a
resource at its position. Layout, controls beyond the strings they show,
callback payloads, and link targets are never reached; no message read is
issued for a card. `nonsupport` events adopt a matching root's authoritative
type/content through one read. Merged-forward messages deliberately perform no
current-message read or child-resource fetch. The Channel emits an empty
`<content />` plus `<refs><merged-forward message_id="..."/></refs>`; a card
gets `<refs><card message_id="..." note="..."/></refs>` whose note says the
message is a rich card the model can pull in full with lark-cli, the one place
Channel content names a lookup tool (operator ruling, 2026-09-14). Actionable
reply/quote ancestry is likewise a `<reply-to>` reference with only the parent
id and a best-effort proven type; parent content is never injected.

Rich posts prefer nested `content_v2` over legacy `content` and never
concatenate both. A structured `at` node stands as the placeholder it carries;
an `<at>` tag inside a Markdown string is rewritten to the record key it names
(`mention_key`, or `user_id`/`id` equal to a record's key or identity) and
stays literal when no record accounts for it. A Markdown image whose target is
a message image key is that image; a web image stays literal. Links are
Markdown links, rules are `---`, code blocks are fenced. A post node the
flattening does not know is dropped and the body marked incomplete.

The Channel escapes the text once, then substitutes the tokens the message's
own records name in one longest-first pass: a mention record with a user
identity becomes `<at user_id="...">Name</at>`, byte-identical to the syntax
the `reply` tool takes; a record without one (an application) becomes `@Name`;
a resource key becomes its `<attachment>`. Nothing else in the text is
interpreted, so a placeholder or tag the records do not name reads literally,
and `@_user_1` directly before `9:00` still resolves. Identity comes only from
the records; a literal id inside a card's `<at>` is never trusted.

Message GET omits `user_id_type` so bot mentions retain the platform's default
open-ID projection. An explicit `id_type: app_id` record keeps its key/name but
populates no supported user-ID slot. Raw-event mentions still own admission;
parsing occurs before that gate and remains part of receipt regression coverage.

Every image or file a message carries — a message of its own, a post node, a
card component, a Markdown image reference — is discovered by key, listed once,
downloaded, cached, and budgeted the same way, and rendered where it stood.
Downloaded occurrences render exactly `<attachment path="..." />`; non-downloaded
occurrences render exactly `<attachment status="not_downloaded" key="..." />`.
The exported structured attachment retains type/name/key/path/status/reason
details, diagnostics retain the detailed failure reason, and the neutral runtime
attachment retains applicable `kind`/`name`/`localPath` facts. Those facts are
not repeated in the model-visible XML. Audio and media map onto the existing
file/image resource ABI; stickers, shared entities, and unknown types receive
explicit bounded markers instead of raw JSON.

Every accepted inbound owns a session-fenced enrichment context. Session close
revokes it before closing the transport and drains handlers that already started.
A Channel-owned bounded-operation primitive supplies the shared absolute-deadline,
abort, settle-once, and optional late-value-cleanup semantics. The lifecycle
context bounds the whole enrichment to 60 seconds; the attachment resolver
separately owns the 32-unique-resource, 25-MiB-per-resource, and
100-MiB-aggregate policy while retaining one sequential download, each resource
bounded to 20 seconds. The complete pre-reminder body is capped at 160,000
UTF-16 code units: the substituted text is cut at the budget left after the
wrappers, refs, and optional trusted-bot context, backed off before an
unfinished tag or entity, and followed by the truncation marker; the group-bot
block is dropped first when even the marker would not fit beside it. Untrusted
text is escaped exactly once at the final Channel boundary. After current-message enrichment, one optional two-second
parent read may add the bounded reply type; the returned parent body and children
are discarded.

Every Feishu SDK request on this path — enrichment, chat-mode discovery, and
conversation-display I/O alike — is bounded and session-fenced, so a hung request
cannot keep session close or dispatcher restart waiting, a late route result
cannot record a stale message target, and expired display work is reaped.

Sender names are best-effort and never gate delivery. Event-provided names win;
known/trusted bot state names bot senders without a contact call; and every
accepted unnamed human message makes one thin `contact.v3.user.get` attempt. The
Channel bounds that attempt to the lesser of 2,000 ms and the remaining inbound
budget and fences it with the current session lifecycle. The transport keeps no
positive/negative cache, in-flight de-duplication, per-user version, or
permission circuit. Feishu code `99991672`, any other nonzero response,
malformed/missing names, timeouts, and transient errors affect only the current
message, so the next accepted unnamed message queries Feishu again. Unknown names
are omitted. `create_time` is rendered in the process-local time zone as unpadded
`YYYY-M-d H:m:s`. The final standing Channel reminder (`CHANNEL_REMINDER`)
frames the chat as the user's direct conversation interface for the session and
states that only `reply` tool messages reach the chat (see *Inbound routing*
above).

Source:

- `/packages/channel/feishu-transport/src/parse/`
- `/packages/channel/feishu-transport/src/transport/message-read.ts`
- `/packages/channel/feishu-transport/src/transport/feishu.ts`
- `/packages/channel/feishu-channel/src/feishu-bounded-operation.ts`
- `/packages/channel/feishu-channel/src/inbound/enrich.ts`
- `/packages/channel/feishu-channel/src/inbound/work.ts`
- `/packages/channel/feishu-channel/src/inbound/reply-ancestry.ts`
- `/packages/channel/feishu-channel/src/inbound/attachments.ts`
- `/packages/channel/feishu-channel/src/inbound/render.ts`
- `/packages/channel/feishu-channel/src/inbound/pipeline.ts`

### Routing document

The Feishu document lives at
`~/.dreamux/state/<dispatcher-id>/feishu-routing.<channel-slug>.<digest>.json`,
one file per configured channel id, written `0600`. It holds three sections in
one consistency domain: `bindings[]`, the target routes actually installed, each
carrying its Team name, its optional space id, and `root_message_id` — the
visible message a topic-kind binding's own conversation replies under, so a
Channel-authored card for that topic lands there instead of at a guess. Automatic
provisioning sets it at bind time; a topic bound through a path with no message
id to hand (or written before roots were persisted) starts `null` and is filled
once, and a rebind that carries no root keeps the one the row holds, decided
inside the same commit; it is always `null` for a `group`/`p2p` binding; `spaces[]`, the registered
Collaboration Space policies with their creation facts; and `subscriptions[]`,
the documents a recipient follows, each a
`(file_token, file_type, team_name, created_at)` row whose `team_name` is `null`
for the Dispatcher Agent. A space policy is what entitles a binding to be
installed, and a Team closing removes the bindings that named it *and* the
documents it followed in one commit, so splitting them would only invent a
cross-file transaction.

The `(file_token, team_name)` key is what makes "a recipient writes only its own
row" structural rather than a check, and two recipients following one document
hold two rows. No title is stored: the metadata read at subscribe time exists to
prove permission, and its answer is not persisted.

Work in flight is deliberately absent. Disk commit is the authority: every change
is queued on one tail, prepared on an isolated copy of the last committed
document, written atomically, and only then published, so what a caller reads is
what was persisted. A mutator reports whether anything really changed, so an
idempotent repeat costs no write and no false `updated_at` bump. Session close
drains the tail so no queued commit is abandoned.

There is no migration path. A malformed document, an unsupported version, a
foreign `channel_id`, or a missing section fails loud, and the operator recreates
the rows through `bind_channel` / `bind_collaboration_space`. `subscriptions` is
the one section a document may legitimately lack — a file written before it
existed loses no fact, so it reads as `[]` and the version stays `1` — while a
present-but-malformed one fails loud like the two beside it. Core's own removed
routing state — `channel-bindings.json` and `collaboration-spaces.json` at the
dispatcher root — is no longer detected or read (R47): a leftover from before
a Channel owned this state is inert residue that does not block `dreamux
serve` or show up in `dreamux doctor`.

Source:

- `/packages/channel/feishu-channel/src/routing/store.ts`
- `/packages/channel/feishu-channel/src/routing/document.ts`

### Team binding and authorization

**An agent's `chat_id`/`message_id` is trusted, with one guard that every send
shares.** Nothing checks that a supplied pair names the conversation the calling
Team is actually bound to — the model is expected to echo the ids its own
inbound `<channel>` envelope carried, and `FeishuOutbound` sends to whatever
chat it is given, replying under `message_id` when one is supplied. The one
exception is address-less: inside a chat that carries a Collaboration Space, a
message with no `message_id` does not open a fresh top-level message (which
would seat a new topic on the sender's behalf) — it lands under the calling
Team's own bound topic's persisted `root_message_id` when exactly one topic
names that Team, and is refused with an instruction to pass a `message_id`
otherwise. Every other Feishu chat keeps the no-guard behavior.

That rule is one private step of `FeishuOutbound` (`resolveTarget`), and both
`sendText` and `sendCard` pass through it, so `reply`, `ask_user_question` and
an extension's `sendCard` are addressed identically. What varies is the sender:
an `agent` (a TeamLeader, or the Dispatcher Agent, which owns no Team and is
always refused an address it did not name) derives; the `channel` never does.
An MCP caller becomes a sender in one place (`agentSender`), and an extension's
`sendCard` takes the caller its tool handler received as an optional `caller` —
a background call has none and so must name its `replyTo` in a Space chat. The
Channel's own sends (an answer to an inbound message, a `/introduce`
acknowledgement, a binding, unbinding, dissolution, or space notice) are sent as
the `channel`, so the `bind_space` receipt stays a chat-level message in the
container and an unbind or dissolve notice, sent after its route row is gone,
replies under the root preserved when the row was deleted.

Binding a conversation to a Team is the Channel's own decision, made with that
Channel's own tools. Team MCP has no `bind_channel` and no `transfer_back`: only
Feishu knows what a chat, a topic, and a parent group are, so only Feishu can say
which of them a Team answers in. Rebinding is `bind_channel` with a different
`team_name`. The previous owner comes back in the tool's own
`previous_team_name` result field, and — since the operator ruled it — also
appears on the binding card as a `Previous Team` line, on every path that binds
rather than only this tool's. The two are separate facts about the same rebind,
and reading one as the other is a mistake this sentence used to invite.

The binding operations take a `FeishuTarget`, so the kind is the caller's to
state rather than something the operation guesses. An MCP caller cannot state
it — the wire input is a bare `chat_id` with no kind, and `bind_channel` reads
one as a group. Only inbound projection knows a chat's kind, which is why a
slash-command bind, carrying the projected target, is the path where
`isBindableTarget`'s direct-message guard actually engages.

**Binding the whole chat a Collaboration Space sits on is refused.** A `group`
row on a Space's container answers `plan` for every topic under it — a topic
resolves to its parent group before `provision` is reached — so such a row makes
the Space silently stop giving new topics their own Team. `FeishuRouting.bind`
refuses it inside the same commit that enforces `requireOwner`, and for the same
reason: a precondition read outside the commit is a precondition about a document
that has moved on. Because the rule lives at the routing document rather than at
one entry point, `bind_channel` and `/bind` are refused identically, and no
caller can reach the document without passing it.

The rule is deliberately narrow. Only `kind: 'group'` is refused; one topic
inside the Space stays an ordinary bindable target, which is exactly what
automatic provisioning installs (`feishu-provisioning.ts`). Refusing topics too
would break the mechanism the rule exists to protect.

**The reverse order is refused too.** `bindSpace` used to check only
`document.spaces`, for a duplicate space *name*, so registering a Space on a
chat that already carried a group binding left that row in place and reproduced
the identical shadowing from the other side. It now refuses a container chat
that carries a `group` row, inside its own commit, naming the Team that holds
it so the operator knows what to unbind. Topic rows never conflict, which is
what lets a Space with live provisioned topics still be renamed or repolicied.

The rule is one invariant, not two checks that happen to agree: **a chat carries
either a whole-chat binding or a Collaboration Space, never both.** It is stated
once on `FeishuRoutingDocument` in `routing/document.ts` — the type that
declares `bindings` and `spaces` together, and whose header already explains
that they are one consistency domain — and enforced at the only two writes that
could break it. Each write is guarded by a scan of the collection it does not
itself modify.

**The rule guards writes, never startup.** A document written before the rule
existed can still hold the coexistence, and it loads: `validated` checks the
envelope — object, version, channel id, both sections present as arrays — and
never inspects a row. Nothing on the startup path writes, either: `initialize`
loads the document and subscribes, `start` wires the bot callbacks, and the only
event-driven routing write is `forgetTeamRoutes`, which removes rows. So neither
refusal can be reached while the channel comes up. `plan` keeps answering for
such a document exactly as it did, and the conflict is reported by the next
write that names the chat. This is deliberate: a write is an act an operator is
present for, while a channel that refused to start over state it already had
would take down every other conversation it serves to report one misconfigured
chat.

Authorization is the caller-scoped catalog itself, not a check inside a shared
handler. `bind_channel` and `unbind_channel` are registered twice, once per caller
kind, with disjoint schemas:

- the Dispatcher's take a `team_name` and may move or release any route;
- the TeamLeader's have no team field at all — its Team is the one Core baked
  into the lease. On whole-group `bind_channel` (no `thread_id`), a TeamLeader
  may bind itself onto a chat even if another Team was previously routed there
  (reporting `previous_team_name`, releasing the previous Team's COT fence, and
  resetting omitted whole-group `trust_group` / `require_mention` /
  `unmentioned_cooldown_ms` overrides to defaults rather than inheriting the
  previous Team's settings), except that setting whole-group options is refused
  when another Team owns an exact topic in that chat. On topic `bind_channel` (`thread_id` supplied) and on
  `unbind_channel`, a TeamLeader still reaches only routes that are unbound or
  owned by its own Team (`requireOwner`, which also prevents a topic bind from
  shadowing another Team's parent-group binding). Whole-group overrides apply
  when an inbound target resolves to the whole-group binding itself or to an
  exact topic owned by the same Team, never onto another Team's exact topic
  binding.

A TeamLeader therefore cannot bind or unbind another Team by name, because the
`team_name` argument does not exist on its catalog. On `unbind_channel`, a
refusal says only that the route belongs to someone else — which Team owns a
route is a Dispatcher read. `list_bindings` and every Collaboration Space tool
stay Dispatcher-only: the channel-wide routing table and Space policy are
operator work.

The order of a bind is a concurrency contract, not an implementation detail.
Target resolution from the selector, the bindability check, and the Core
`team.status` routability proof all complete **before** the routing commit is
queued, so no external call is ever in flight while the commit tail is held. The
commit mutator itself is synchronous and performs no external I/O. The
`requireOwner` precondition and the displaced-owner read are evaluated **inside**
the mutator, because a precondition read outside the commit is a precondition
about a document that has already moved on. Only after the commit does the
Channel fence the previous owner's presentation, release the fence for the new
one, and send the notification card.

Refusing to route to a Team that cannot answer is the one moment the question can
be asked: `team.status` is invoked before the row is written and before the
conversation is told. A nonexistent Team throws Core's `TEAM_NOT_FOUND`
unchanged; a closed Team is a successful status response whose `team.status` is
`closed`, which the Channel rejects. A Team that dissolves afterwards converges
through the `team.state` event instead.
The same response is the flat canonical Team summary returned by create.
Manual bind makes exactly this one status call and also rejects a summary
whose `leader_state` is null, preserving the existing interrupted-creation
guard before route persistence.

What Core owns is the lease scope. Every Channel MCP call carries a
`ChannelMcpCallContext` of `dispatcher_id`, `channel_id`, and the caller
(`dispatcher`, or `team_leader` with its `team_name` and `leader_name`), baked in
when the runtime's catalog was frozen. Routing identity is never part of the
model-facing tool schema, so a runtime cannot name a scope it was not given.

Source:

- `/packages/channel/feishu-channel/src/routing/operations.ts`
- `/packages/channel/feishu-channel/src/routing/index.ts`
- `/packages/channel/feishu-channel/src/routing/store.ts`
- `/packages/channel/feishu-channel/src/tools/routing-tools.ts`
- `/packages/channel/feishu-channel/src/tools/registry.ts`
- `/packages/dreamux/src/service/channel-service/mcp-delegate.ts`
- `/packages/dreamux/src/service/team/mcp.ts`

### Collaboration Spaces and provisioning

A Collaboration Space is a Channel product flow, not a Core entity. Core has no
Collaboration Space service, no space store, and no `collaboration_space` Command
namespace; the operator config no longer reads a `collaborationSpace` block, and
a leftover one is tolerated and ignored, like any other retired key.

For Feishu a Space registers either a native topic group or an ordinary group
using thread message format for automatic per-topic provisioning. Its four
Dispatcher-only tools register an existing external
container with a creation policy (leader runtime, optional identity, optional
repository) and read it back. They do not create the external container, and
unbinding removes future provisioning policy without deleting the container,
existing topic bindings, or Teams already provisioned under it; dissolving one of
those is an ordinary `team.dissolve`.

Space mutation receipts are compact: bind returns `{ space_name, chat_id }` and
unbind returns `{ unbound }`. List rows contain `space_name`, `chat_id`,
`display`, `leader_agent_runtime`, and `repo_path`. `get_collaboration_space`
keeps the full policy and topic bindings, including the actual configured
`identity` string or `null`; it does not replace that text with a presence flag.
A missing space remains `{ space: null, targets: [] }`. Source:
`/packages/channel/feishu-channel/src/tools/space-tools.ts`.

Switching an ordinary group to chat message format preserves its space policy
and all saved topic bindings, pauses automatic provisioning, and sends unbound
threads to their parent-group binding or Dispatcher. A registered space excludes
a whole-chat binding, so its unbound threads and chat-level messages reach the
Dispatcher. Switching back to thread message format restores provisioning
without re-registration. A format switch writes no routing state, adds no mode
record, and does not cancel a provisioning run already holding its policy
snapshot. Restart uses the existing policy and binding records normally.

Provisioning is process-local by design. It runs as an in-memory sequence and
persists nothing until the binding is actually installed: no saga, phase, outbox,
or recovery cursor. Losing the process loses the unfinished operation, and a
restart recovers only the already-persisted Team records, Space policies, and
completed bindings, with no resume scan. What Core sees is only `team.create` and
`team.submit`; it is never told that a Space exists or that a topic is a child of
a group. The provider claims no topic-created or topic-closed lifecycle support;
provisioning begins on first accepted topic inbound.

At creation, Feishu appends reply guidance to the configured identity string,
using the target chat ID and the first submission's actual message anchor.
An absent configured identity produces the guidance alone. The space policy is
not mutated. Existing Core string storage, restore, and provider append paths
carry the whole identity; restore does not append the guidance again. This is
creation-time prompt guidance, not a new address cache or routing fallback, and
it does not rewrite existing or manually created Teams.

The run order is the one that degrades honestly — create the Team, commit the
route, announce it, deliver the message — and every exit before `team.submit`
answers `unsubmitted`, which the inbound path answers by replying a fixed notice
under the triggering message: `Could not start a Team for this conversation. The
reason is in the Dreamux log.` A submission the just-provisioned Team rejects
(`rejected`) is answered the same way. There is no Dispatcher fallback on this
plan — the recipient a Collaboration Space message was routed to is its own
Team, and a failure to produce one is reported where it was written rather than
repaired by delivering to somebody else. The reason stays on the delivery log
line: the raw failure text can name this host's absolute state paths, which do
not belong in a group chat. `failed`, `ambiguous`, and `error` are logged with
no notice, as before, because they prove nothing about whether a turn exists.
One caller of the same delivery entry point is not an inbound message and gets
no notice: a settled question-card answer whose topic plans provisioning is
dropped with a log line, since handing an already-settled answer to a different
recipient risks a second turn for one answer. The
`team.create` summary carries the Team lifecycle, leader name, configured runtime
ID, and runtime cwd, so the Channel can render the route card without an
immediate `team.status` round trip. A failure after `team.create` leaves an ordinary Team
nothing routes to: an accepted orphan an operator can see and use, deliberately
not compensated.

Manual binding and automatic provisioning use the same BindingOperations
post-commit presentation path. Automatic provisioning passes the result of
its committed routing bind to that path. If another Team took the topic while creation was pending,
the returned previous owner is retired before the created Team claims the
route and its binding receipt is sent. Rebinding the same Team does not retire
its presentation. A failed routing commit produces neither release nor claim
nor receipt; the prior committed route and display remain. The announcement
uses the bind result's root message instead of re-reading mutable routing.

Idempotency comes from one choice with several consequences: the `team.create`
`request_id` is the inbound message id, used bare.

- The platform redelivering one message replays that id, so Core's `team.create`
  idempotency answers with the Team the first attempt made instead of building a
  second one. If the first attempt died between `team.create` and the routing
  bind, the replay returns the same Team summary and the run installs the
  binding, which recovers half-finished provisioning rather than duplicating
  it.
- A new message always mints a new id, so after a Team is dissolved the next
  message to that topic provisions a fresh Team. A thread-scoped id could not:
  Core keeps a request's acceptance in its Team record while that valid record
  exists, so a thread-scoped id would replay `closed` rather than provisioning
  fresh work. A replay whose
  Team has since closed is reported `unsubmitted` and answered with the in-place
  failure notice.
- The cost of message scope is that a *different* message arriving after a
  partial failure creates a second Team. That window is knowingly left
  undefended: closing it needs durable per-target request state this design has
  declined to keep.
- A redelivered id whose policy snapshot changed in between hashes differently,
  so Core raises an idempotency conflict, the run reports `unsubmitted`, and the
  triggering message is answered with the in-place failure notice.

Concurrent messages to the same new topic share one in-flight run keyed by target:
the first supplies the first delivery, and the rest wait for the binding and are
then submitted through the route it installed. That process-local map is the only
thing that prevents two Teams for one topic, and it is enough, because a process
that dies mid-run leaves no Team the next process could duplicate a route for. A
waiter that finds no installed route answers `unsubmitted`.

`FeishuSpaceRecord` carries no policy `generation` counter: its only reader was
the `bind_space`/`get_space`/`list_spaces` output schemas surfacing it
verbatim, so it named a fact no decision turned on and was deleted (R38).
`bindSpace` still replaces the stored policy outright on a rebind; nothing
tracks which revision an already-running creation captured.

Source:

- `/packages/channel/feishu-channel/src/feishu-provisioning.ts`
- `/packages/channel/feishu-channel/src/routing/document.ts`
- `/packages/channel/feishu-channel/src/routing/index.ts`
- `/packages/channel/feishu-channel/src/routing/naming.ts`
- `/packages/channel/feishu-channel/src/tools/space-tools.ts`
- `/packages/dreamux/src/config/config.ts`

### Routing notification cards

Routing notification cards are rendered from this Channel's own records, at the
moment this Channel changes them, and no Core event is involved — Core publishes
no binding fact, because it holds none.

There are six renderers, and their field sets are the content contract:

- **route bound** (manual bind, or an automatic provisioning announcement):
  target display, binding kind (topic or group), Team name, TeamLeader name,
  configured Agent Runtime ID, and runtime cwd;
- **route unbound** (manual Channel MCP unbind): target display, binding kind,
  Team name, and an explicit statement that only the route was removed and the
  Team remains active;
- **Team dissolved** (routes removed after final `team.state(status: 'closed')`):
  target display, binding kind, Team name, and the confirmed Team-closure cause;
- **route ended** (early route removal after an inbound `TEAM_CLOSED` rejection):
  target display, binding kind, Team name, and cause-neutral wording because
  dissolution may still be in progress and may be refused;
- **space bound**: space name, container group display, TeamLeader runtime, the
  workspace — which renders the configured repository path when the policy has
  one — base ref, and a note that new topics get their own Team;
- **space unbound**: space name, container group display, and a status line
  saying provisioning stopped while existing Teams and bindings are unchanged.

The route-bound, route-unbound, and Team-dissolved cards use Card 2.0 with
English fixed copy and literal `plain_text` dynamic values. The cause-neutral
route-ended card and Collaboration Space cards keep their existing schema.
Cards render display fields, Team facts, and the Space's own policy without
rendering prompts or raw errors. The repository path is deliberately visible
to the members of the bound conversation; the user-visible half of that disclosure is
[`/.agents/product/README.md`](/.agents/product/README.md).

Where a card goes follows the target, except that a bind may say otherwise. A
route card for a topic replies under that topic's own persisted
`root_message_id`, read off the binding row rather than guessed. A topic route
with no root yet gets one two ways, and neither guesses. First, the first
message accepted in a bound topic teaches its route: the root the event names,
else that message, which is then the topic's first and its own root — written by
`FeishuRouting.fillTopicRoot`, which fills only a null field and touches nothing
else, so `/bind` or `/dissolve` typed in a pre-existing topic finds its root
already there. Second, a notice that has no message address at all (a tool bind
of a topic, a route removed by a Dispatcher-side dissolve before any message
arrived) asks Feishu for the topic's root by topic id — the earliest message
the topic lists, or the `root_id` it carries — and remembers it on the row when
the row still exists. Only when that read is unavailable or fails is the
notification skipped and logged: it never falls back to the parent chat and
never opens a new topic, and a bind that was allowed does not start failing
for it. A route card for a group is sent to the group, where a fresh top-level
message is the only option. Collaboration Space cards always send a fresh
top-level card to the container chat, which in a Feishu topic group creates a
new topic.

`bindChannel` takes an optional `announceIn`, defaulting to the target it bound.
A `/bind` supplies the conversation the command was typed in, which is how an
operator who types it inside a topic hears back in that topic instead of
watching the card open a topic of its own; an MCP-initiated bind supplies
nothing, because a tool call has no conversation to answer into. What the card
*describes* is always the bound target, and route release and claim always use
the bound target too — only the destination moves. When `announceIn` differs
from the bound target (only a `/bind` typed inside a topic that binds its
parent group), the receipt replies under the announce target's own root when
it already has a binding, else under the message `/bind` was typed in reply-
chain terms, else it follows the same read-or-skip rule — it is a receipt about
the bind, not itself part of the newly bound conversation.

The committed routing owner reports the exact replaced row separately from
the Team that served the target before binding, including parent inheritance.
Presentation release uses the latter; `previous_team_name` and the receipt
card still describe only an exact replaced binding. Taking over an inherited
topic therefore retires the old Team's card without changing the public
previous-binding response.

A bind or provisioning card that was actually sent is also its Team's first
chain-of-thought anchor, under three conditions. The card must be on screen:
the offer is made from the send's own success, so a skipped, failed, or
session-cancelled notice offers nothing. The TeamLeader must still have no
anchor when the send finishes, not merely when the bind committed: the card
only initializes, so an inbound message that arrived while it was in flight
keeps the anchor it took, and a leader whose Team closed takes nothing. Nor
does one whose route no longer serves the card's conversation when it lands:
the offer is checked against the routing document then, because the leader
fence remembers a released target only for a leader that already had COT
state. And the card must have landed in the bound
target itself, so a receipt announced elsewhere (a `/bind` typed in a topic
that binds its parent group) anchors nothing, as do unbind, dissolve, and space
notices. That condition is load-bearing: a topic can hold a binding row of its
own in an ordinary chat, so without it a `/bind` typed in a topic another Team
answers would seat the newly bound Team's first card inside that other Team's
conversation, and the lifecycle fences, which are per leader, would not stop it.
The Dispatcher never takes an anchor from a card.

That is a different fact from the topic's persisted `root_message_id`: the root
is where the Channel's own cards reply, the anchor is where a Team's first card
displays, and nothing restores an anchor from the persisted root. After a
restart a TeamLeader has none until its first inbound message.

Delivery is best-effort and live-session-only. The send is never awaited by the
operation that caused it, so a card that does not arrive leaves the routing
change committed, which is the fact that mattered. Each notification runs
independently with no ordering guarantee relative to another, is bounded to 20
seconds, and retries one failed attempt exactly once. A stale session fence stops
it before the first attempt and before the retry. `FeishuTransport.sendCard`
accepts a caller-owned `AbortSignal` and forwards it through the SDK client's
cancellable HTTP request path, and session close aborts in-flight notification
work before closing the bot, so a hung card request cannot hold dispatcher
shutdown. Cancellation cannot retract a request already accepted by Feishu, so a
retry can duplicate a remotely accepted card.

Source:

- `/packages/channel/feishu-channel/src/cards/binding-notification.ts`
- `/packages/channel/feishu-channel/src/routing/operations.ts`
- `/packages/channel/feishu-channel/src/outbound/index.ts`
- `/packages/channel/feishu-channel/src/cot/adapter.ts`
- `/packages/channel/feishu-channel/src/session/session.ts`
- `/packages/channel/feishu-channel/src/inbound/target.ts`
- `/packages/channel/feishu-transport/src/transport/feishu.ts`

### Dispatcher-scoped core events

Each `DispatcherService` owns one in-process `DispatcherCoreEventBus`. It is a
best-effort distribution helper, not a fact owner or store. Existing owners
publish after their normal write point: `TeamService` publishes Team status and
concrete leader changes; `AgentIdentityStore` publishes TeamLeader and TeamMate
status changes; the conversation projection publishes display-only input and
activity facts for the dispatcher agent and TeamLeaders. Routing produces no
core event — a Channel already owns its routing records, so it describes its own
state from them at the moment it changes them, and Core publishing a binding fact
back would mean Core holding one. Workflow, scheduler, and host-maintenance events
are deliberately absent.

Display producers skip DTO construction when the bus has no current source.
Committed identity observations and the Team's owned roster still advance, so
a later subscriber receives subsequent facts from current owners without replay
or cold roster lookup.

The published catalog is an explicit set of four kinds: `team.state`,
`teammate.state`, `teammate.input`, and `teammate.activity`. The last two are
the whole conversation, split by producer: Core says what it admitted, and the
runtime says what it did. Both are **actor-scoped** — they name the Dispatcher
or TeamLeader whose conversation they belong to and carry no `turn_id`, member
set, or presentation identity, because a provider folds any number of Dreamux
submissions into one runtime-native turn and no display fact can honestly name
the submission that caused it.

Every member of the four events is spelled in camelCase (`schemaVersion`,
`occurredAt`, `teamName`, `teammateName`, `leaderName`, `sourceId`); values
such as `team_leader` are values, not member names (operator, 2026-09-18:
「应该是全都改成驼峰。外层也是」, scoped to these four events). Other
channel-seam types and every wire payload keep their own spelling; the
remaining snake_case types in `@excitedjs/dreamux-types` are tracked in
[#447](https://github.com/excitedjs/dreamux/issues/447).

`teammate.input` is published at the moment of submission, before any runtime
has accepted it, so a submission that fails is visible together with the text
that failed. `teammate.activity` carries the runtime's own `RuntimeActivity`
(`assistant.message`, `assistant.reasoning`, `tool.call`, `token.usage`, `context.compacted`,
`turn.interrupted`, `turn.ended`), with reasoning fragments passed unchanged and
other payloads redacted in place —
native ids, `occurredAt`, structured `arguments`, `result` and `error` — so
there is one activity vocabulary from runtime to Channel, and a runtime that
learns to report something new adds a member and changes no event catalog, no
seal, and no Channel subscription. `token.usage` carries cumulative counters
rather than conversation content and is live-only; `context.compacted` and
`turn.interrupted` carry no text at all, only the fact and its id.
`turn.ended` is the display stream's
terminal, carrying the producer's own reason when it has one. When Core
already has queued follow-up work for the same Agent (such as a pending launch
refresh, or future `/new` / `/clear` session resets), Core marks that retiring
`turn.ended` activity with `continues: true` so Channels still receive and
render any terminal failure reason without closing the active turn surface
prematurely. Core publishes
that same terminal itself for an input no runtime ever accepted, because such
an input still opened a surface that nothing else would close.

Every `ChannelCoreEvent` is built by its producer as a fresh typed object
literal, so kind, schema version, and shape are already the compiler's to
guarantee — there is no second, runtime catalog check. Sealing is the one
place a fact becomes deliverable: it deep-freezes the event so nothing can
rewrite it after it has been broadcast.

A Channel session receives one read-only `ChannelEventSource` with a single
`subscribe(listener)` and an idempotent `unsubscribe()`. One subscription receives
the whole `ChannelCoreEvent` union and demultiplexes inside the Channel, so adding
an event changes only that catalog and its consumers.

No event carries a turn identity: presentation correlation is the `source_id` a
caller supplied, echoed back on its own input as `sourceId`, and nothing exposes a
runtime-native Turn object or transcript. Conversation payloads other than
reasoning append fragments are redacted whole: user/assistant display text, tool results, and the
argument payloads and invocation strings alike. Reasoning is the narrow exception
requested on 2026-10-22 ("chunk 先不脱敏了，麻烦"); there is no streaming
redaction buffer in Core. The 2026-09-09 argument
exemption was withdrawn ("全量脱敏，跟其它成员一视同仁", 2026-09-11; see
[the task record](../tasks/channel/redact-tool-call-arguments/README.md)) — a
secret in a command reaches a chat surface the same way a secret in a result
does, so both go through one policy. Core bounds nothing; the Channel parses JSON and cuts a string only at its native
send limit. Other event metadata does not expose a runtime transcript or its
path. Raw arguments carry the values submitted to a tool under the same
redaction guarantee as a result body. Both are redacted by walking the JSON
value, never by pattern-matching a serialization: a field whose name says
secret has its value destroyed, every string leaf goes through the text rules,
and the Channel receives the same JSON value, not JSON text. No member says
whether a rule fired; nothing read such a flag. The
capability itself lives in `@excitedjs/dreamux-utils`; Core only calls it.

Delivery is live and best-effort: Core invokes listeners in publication order
without awaiting them, and a listener's exception or rejection never escapes into
admission or settlement. There is no FIFO, backpressure, timeout, acknowledgement,
retry, replay, snapshot, or final-delivery guarantee. A listener keeps its
synchronous projection bounded; a reaction needing asynchronous persistence fences
its in-memory authority synchronously and serializes the durable write on a
Channel-owned mutation tail that `ChannelSession.close` awaits. The bus does not
become a new state owner, and providers never receive core service/store instances
or raw listener-management surface.

Core installs the source during `initialize`, before `start` opens external input,
which is what makes subscribe-before-admission provable. Stop and start-failure
cleanup revoke the whole session source before closing the session; later
subscription attempts fail and old handles become no-ops.

Source:

- `/packages/dreamux-types/src/channel.ts`
- `/packages/dreamux/src/service/dispatcher-core-events/`
- `/packages/dreamux/src/service/agent/store.ts`
- `/packages/dreamux/src/service/team/store.ts`
- `/packages/dreamux/src/service/channel-service/index.ts`
- `/packages/dreamux/src/service/dispatcher-core-events/conversation-projection.ts`
- `/packages/dreamux/src/service/agent/service.ts`
- `/packages/dreamux/src/service/agent/runtime-generation.ts`
- `/packages/dreamux/src/service/dispatcher-service/index.ts`

### Feishu conversation display

The neutral conversation projection is a capability of the dispatcher agent and
team-scoped entities, not a Feishu role filter in core. TeamLeaders and Team
members publish the event surface; team-less dispatcher-spawned TeamMates do not
participate. Its scope is either a team-less dispatcher or a named
TeamLeader/Team member. Core's `actorScope` predicate rejects out-of-scope actors,
including team-less non-dispatchers, before any fact enters the bus. Separately,
Core carries no Channel origin; the Channel decides whether its recipient has an
anchor where the activity can be displayed.

The Feishu session subscribes through `FeishuCotAdapter`, which owns recipient
anchors and card transitions. `CotCardWriter` owns serialized create/append,
500ms pacing, terminal writes, drain, and failure cleanup; `CotOutbox` in
`recipients.ts` owns bounded event buffering. `reasoning.ts` plans native part
events and updates the open-part map only after admission. This map retains
each native part's display id until that part closes, avoiding a hash for every
increment. `card.ts` owns wire event shapes. Presentation is keyed by
*recipient*: every TeamLeader, and the Dispatcher Agent, owns one standing anchor
and at most one open card, whichever
Feishu chat, DM, group, or topic supplied that anchor. A target is an attribute
of the anchor, not a state key or a card partition, so a conversation that moves
between chats moves its one card rather than growing a second. None of it is
durable — closing or restarting the session loses every anchor and open-card
reference by design, with no restore, replay, or backfill.

Only a Channel user message moves an anchor, and the Channel advances it on the
single Core event timeline when Core publishes `teammate.input` for that
message's `sourceId` (2026-12-31 operator ruling in
[refactor-plugin-platform-and-swarm](/.agents/tasks/architecture/refactor-plugin-platform-and-swarm/requirement.md)).
Before calling Core, `FeishuTeamSubmitter` registers `{ recipientKey, anchor }`
in `FeishuInboundCorrelations` keyed by `sourceId` without creating state,
moving the anchor, or opening a card (and route release drops pending anchors
for that target via `dropForTarget`). When Core admits the input and publishes
`teammate.input(sourceId)`, `FeishuCotAdapter.onInput` claims that pending
anchor (matching both `sourceId` and `recipientKey`), re-checks live COT mode
and the leader fence, closes any still-open predecessor card as done, replaces
the standing anchor, opens the successor receipt card under the new message,
and suppresses echoing the already-visible user body. Because the anchor moves
only when Core publishes `teammate.input`, refused, closed, or duplicate
submissions never open a ghost card or disturb an open card, and no
pre-admission anchor rollback path exists; `finally` simply releases any
unclaimed correlation entry. A Reply is outbound only: its receipt never
creates, replaces, defers, or retires an anchor and never opens, moves, or closes
a card. A bind card that was sent may initialize a TeamLeader that has no standing
anchor and never replaces one (see *Routing notification cards*), while the
Dispatcher has no installation or restart anchor and stays anchorless until its
first Channel user message.

Anchors consult two bounded fences: a leader-wide fence set by Team close and
endpoint-scoped route fences set by unbind or replacement, each retaining at most
512 entries. Team starting/running clears both kinds for that leader, while a
matching re-bind clears its endpoint route fence. Removing an exact topic
binding retires the presentation it produced, then claims the committed
parent fallback at that visible target so fresh submissions are admitted,
including when the fallback serves the same Team. This does not revive the
old anchor or rewrite its provenance. Anchor admission checks its visible
`target`. Route-driven interruption also compares the
anchor's `servingTarget`, captured from the route that actually submitted it.
Releasing a parent-group route retires a topic card served by that route;
independently served exact topics survive. A later exact binding does not
rewrite the provenance of an existing parent-served card. Dispatcher fallback
has no serving target. Committed route removals retire presentations even when
their notification is silent; failed commits retire nothing. This fact stays
inside the existing Channel-owned anchor, with no persisted routing field or
Core payload. Fencing is the whole of the
TeamLeader's extra lifecycle policy; the Dispatcher, having no Team, is never
fenced. Feishu
ignores Team-member events explicitly and never routes them through a
recipient's state.

Once a recipient has an anchor, Core-projected assistant text, tool calls and
results, the lines the Channel renders itself from text-free activities — the
token-usage line from `token.usage`, `COMPACTED SESSION` from
`context.compacted`, and `[Request interrupted by user]` from
`turn.interrupted`, each an assistant-role row — and inputs enter its display.
A row's display id is its namespace plus a source: `message`, `compacted`,
`interrupted`, and `usage` rows take the activity's native id, a tool row
`call` and its result `result` with the call id, and the rows the Channel adds
itself — `input` echoes, the opening `receipt`, an `end` reason — a random
source. The namespace is what keeps apart two rows whose activities share a
native id, such as one turn's usage and interrupt marker. Ordinary inputs retain their bodies.
Automated inputs use compact Channel-owned labels: `TEAMMATE CALLBACK` with the
producer name, `CRON TRIGGERED`, `WORKFLOW FINISHED` without a name, and
`SYSTEM RESTARTED` for the current Dispatcher system notice. Completion kind and
producer name come from structured provenance supplied by the completion owner,
never from parsing its notification text. `TeammateInputEvent.notice` carries
`TeammateInputNotice`: `{kind: 'teammate_completion', producer}`,
`{kind: 'workflow_completion'}`, `{kind: 'teammate_message', producer}`, or null
for ordinary inputs. A member-to-owner send supplies the message notice from
its authenticated member scope. For a TeamLeader recipient, Feishu renders
`TEAMMATE MESSAGE FROM <producer>` instead of the body. Dispatcher owners and
peer sends retain their existing presentation; completion callbacks remain
separate. The producer is the
host's Agent identity name and travels unchanged, like `teammateName` in the
actor scope; it is not part of the redacted notification body. Its owning
identity store validates the name before creation.
The model-facing body stays intact.

The optional Feishu channel config `cot.reasoning` defaults to false. Enabled
reasoning uses native `REASONING_START` / `REASONING_MESSAGE_START` (role
`reasoning`) / `REASONING_MESSAGE_CONTENT` / `REASONING_MESSAGE_END` /
`REASONING_END` events (40, 41, 42, 43, 45). The first nonempty fragment opens a
block with `Thinking...`; subsequent fragments append to the same block. An
empty completion closes an existing block but opens nothing. Native IDs and
part positions determine Channel-owned display IDs. No signature or encrypted
value is sent, and these activities remain live-only. A new presentation opens
its own block on new text without replaying an earlier presentation.

COT append requests start at least 500ms apart per presentation, including
successive batches and terminal events; the first append is immediate. Adjacent
pending reasoning content for the same block coalesces before bounded outbox
admission. Text and tool events remain ordering barriers, and the existing
4096-byte event / 50-event and 64KB request limits still apply. Timers participate
in close/drain so pending content precedes reasoning ends and the run terminal.
See [stream COT reasoning](../tasks/channel/stream-cot-reasoning/README.md).
The Channel suppresses only its own already-visible inbound body by comparing
`sourceId` with the bounded set it issued; a source ID's presence alone proves
nothing. Before an anchor exists, there is no place to send a card.

`/packages/channel/feishu-channel/src/cot/card.ts` owns the existing
action names and title words: read/list_files/search/edit map to Read/List/Search/Edit
and prefix a supplied summary with that word. The run action uses Bash as its
untitled name and its summary without a prefix. The edit action also covers Write.
Tools without an action use their raw runtime summary as title, or `toolName`
when untitled, without the former 80-byte name cap. Existing action icons remain.
The Channel does not parse a tool's
argument schema. It selects invocation code language from the existing
`action`: run uses bash, other actions use text. It formats JSON arguments
locally, without a provider language-classification field. Arguments and invocation
strings arrive redacted like every other member. Generic/MCP tools follow the
same display policy. A nonempty invocation always
precedes `arguments`, even for non-Bash tools; only an empty invocation uses
the JSON/text argument fallback. R3 explicitly confirmed this ordering. Codex
web search supplies its native `{query, action}` through that argument fallback.

The native event order remains START, END, then RESULT after execution. No row
sends `TOOL_CALL_ARGS`: the client hides that delta beside a title, so arguments
are rendered through the result's documented rich segments instead. END means
argument input is complete and execution starts, not that execution finished.
The COT Message Brief defines only toolCallId on END, and messageId,
toolCallId, content, and role on RESULT; neither documents a per-tool execution
status field. Status labels used without actual output are therefore part of
this Channel's result content.

A call with items uses the native `list` result alone, whether the call succeeded
or failed. Items retain action icons, the existing soft byte budget, per-item
truncation, and the `+N` more pill. The existing pill budget counts text bytes;
many short items can still exceed the final event budget and fall back to a
status word. The operator declined the R2 accounting change in the task record.
Other calls show their argument code segment without an ARGUMENTS heading,
followed by a separate `{type: "text", text: "###### RESULT\n\n---"}`
segment before the result area, using a sixth-level Markdown heading. Actual
output follows the divider directly, without an additional status line for either
outcome. Without actual output, Complete or
Failed follows the divider according to the call's status, whether or not
arguments exist.
Non-list result assembly fits its two variable strings in
result-then-argument order; it has no later whole-payload dropping stages.

A JSON object or array is formatted with `JSON.stringify(value, null, 2)` and
shown as `{type: "code", language: "json", code: ...}`. Other output remains a
text segment, with the first ten content lines and an English truncation marker
when more exist. A terminal LF/CRLF does not create another content line.
`preserveSpacing` keeps indentation and repeated spaces using U+00A0; single
inner spaces remain ordinary so wrapping still works. Code segments preserve
their own spaces. The full result is classified before line/byte truncation.
The Channel fits title and result text to Feishu's 4096-byte content limit and
checks the complete event before sending; Core never truncates. Tool names are
sent unchanged. START retains its original title-only fitting and final size
check, without a shared title/name budget, under the operator's explicit ruling.

The native client behavior was confirmed by rendering probes: titled rows show
only the title, ARGS deltas beside a title disappear, list segments render pills,
and code segments use the documented `code` field. `app-default_outlined` renders
on titled and untitled rows; the built-in `default` renders no glyph. The current
presentation supersedes the earlier hidden-MCP-arguments and failed-list-details
rules; see [the task record](../tasks/channel/refine-cot-tool-details-and-notifications/README.md).

A card's one terminal is a `turn.ended` activity. There is no per-submission
lifecycle fact at this boundary at all: a provider folds any number of
submissions into one native turn, so settlement could never say whether the card
an operator is watching has finished. When `event.continues === true` (Core
already has queued follow-up work for the Agent, such as a pending launch
refresh or a future `/new` / `/clear` session reset), `FeishuCotAdapter.finishCard`
closes any open reasoning parts, renders a verbose failure `reason` onto the
card, and clears `openCalls` before returning without detaching or closing the
active card. Feishu COT retains stateless `opaqueDisplayId(kind, nativeId)`
derivation without a cross-generation display-ID wrapper or mapping table;
runtimes whose streaming protocols lack native message/turn/compaction IDs
(`pi`, `unagent`, `antigravity` ACP) emit per-instance process-local unique IDs
so multi-generation turns on the same continued card never collide. The end's three statuses are the
card's three terminals, and they are spelled across two AG-UI events, not one:
`completed` and `interrupted` are `RUN_FINISHED` statuses (`done` and
`interrupted`), while `failed` is the separate `RUN_ERROR` event. `RUN_FINISHED`
takes exactly `done | paused | interrupted` — a `RUN_FINISHED` carrying `failed`
was probed live and renders as *completed*, identically to a deliberately
nonsense status, because the client ignores a status it does not know rather
than rejecting the batch. `paused` is documented but never produced here: a card
is open or ended, never held. `RUN_ERROR` carries `{ code }` alone: the
reference documents a `message` beside it, but a card finished with one shows
the client's own fixed failure line and never the supplied string, and a card
finished with `code` alone renders identically, so the field is neither
rendered nor required. The end's reason reaches the operator only as ordinary
text printed on the card just before the terminal — that print is load-bearing,
not a second copy. Two platform behaviors confirmed by a four-card live probe
on 2026-12-22 govern how failure terminals are delivered on the wire:

1. **Strictly monotonic event timestamps.** `createFeishuCotClient` allocates
   strictly increasing per-client millisecond timestamps across events in every
   `appendCot` batch. Sharing the same millisecond across `token.usage`, the
   error-reason `TEXT_MESSAGE_*`, and `RUN_ERROR` causes the Feishu client to
   invert the error text above the usage summary and leave the card header on
   the usage line.
2. **Explicit `completeCot({ reason: 'error' })` after `RUN_ERROR`.** Appending
   `RUN_ERROR` alone — even with monotonic timestamps or in a separate trailing
   batch — leaves the Feishu client showing the last text line without
   transitioning the card to *任务失败*. Calling `completeCot` with
   `reason: 'error'` strictly after `appendCot(RUN_ERROR)` succeeds (on both
   the normal failure path and a pending-failed card quarantined by `/cot off`)
   transitions the card header and single footer to *任务失败* without
   duplicating the footer. `completed` and `interrupted` remain `RUN_FINISHED`
   alone (`completeCot` is not called for them). See
   [fix-feishu-cot-error-termination](/.agents/tasks/channel/fix-feishu-cot-error-termination/README.md).

The reference for all of this is **COT Message Brief** on the enterprise docs
host, `open.larkoffice.com`
(`/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message_cot/cot-message-brief`);
the public `open.feishu.cn` documentation carries no `message_cot` reference at
all, so a reader who checks only the public host will conclude, wrongly, that
this surface is undocumented. It gives the event vocabulary as a numbered enum
(`1 RUN_STARTED`, `2 RUN_FINISHED`, `3 RUN_ERROR`, `10-13 TEXT_MESSAGE_*`,
`20-24 TOOL_CALL_*`, …), accepts either the name or the number in `event_type`,
and spells fields in camelCase — which is what this Channel sends. The fact
closes an already open card and
never opens one, so it is ignored when no card is open — a repeated end is
therefore harmless. A create or append the platform refuses abandons only that
presentation: the standing anchor survives it, and the next opening activity may
open a card there again.

Because the Channel advances the anchor and opens the successor receipt card
inside `onInput` when Core synchronously publishes `teammate.input(sourceId)`,
all subsequent activity Core emits for that turn lands on the successor card,
while refused, closed, or duplicate submissions never open a spent card or
disturb a predecessor card (superseding the earlier pre-admission receipt
window recorded in the
[historical task verification record](/.agents/tasks/channel/feishu-cot-conversation-cards/verification.md)).
An exceptionally early native end or a tool result crossing an anchor
replacement remain the only narrow ordering edges on the display stream.

Every admitted input publishes exactly one `teammate.input`, and the runtime's
own stream carries everything after it; an entity whose conversation is out of
scope publishes nothing. Core redacts input bodies and live activity except
reasoning append fragments, and never bounds them there: a surface cuts what it cannot send, where it sends it —
and paths in the fields covered by redaction are renamed rather than blanked — the workspace
reads `.` and this host's home reads `~`, from prefixes `Server.start()` resolves
once and injects into each conversation projection as a value. Card I/O has a
20-second operation deadline so settled draining state is eventually reaped.

The whole path is display-only and fail-open. Projection publisher, sanitizer,
identity, and logger failures cannot change runtime admission, settlement,
completion delivery, or retention cleanup. Card transport failures abandon only
the presentation. Per-recipient COT display uses one unified 3-state mode
`FeishuCotMode = 'off' | 'on' | 'verbose'` keyed by `teamName: string | null`
(Team name or `null` for the Dispatcher, persisted in
`FeishuRoutingDocument.cot_preferences` and `dispatcher_cot_mode`; legacy V1
boolean `cot_preferences` read as `true -> 'on'`, `false -> 'off'`). Without an
explicit `/cot` preference, Teams owning any binding with `trust_group === true`
or effective `require_mention === false` default to `off`, while ordinary Teams
and the Dispatcher default to `verbose`; explicit `/cot off|on|verbose` always
takes precedence. `on` renders the allowlisted brief progress projection and
`verbose` renders full COT details (including `cot.reasoning` when enabled).
When COT cards are enabled (`on` or `verbose`), no automatic inbound reaction is
added; when a recipient's effective COT mode is `off`, explicit `@-mentioned`
group messages and direct messages (`p2p`) use a fail-open, non-blocking
`Get` → `OnIt` add-then-cancel reaction receipt (`FeishuInboundReactions`, using
optional `removeReaction` on `FeishuTransport`), cleared on outbound reply
(targeted `message_id` with reply-wins latch, or a reply/card omitting
`message_id` — including Collaboration Space replies rewritten to
`root_message_id` — which clears settled `OnIt` and uncertain `Get` receipts in
that chat while preserving still-in-flight pre-admission `Get` receipts), proven
non-turn submission (`abortMessage` on `rejected`, `failed`, `stopped`,
`duplicate`, `appended`, or shutdown without latching retries; `ambiguous`,
non-shutdown `error`, and thrown submit exceptions keep `Get` visible as
settled-uncertain until cleared), Team close, `/cot on`, `/cot verbose`, or
session teardown. Standing reminders stay unchanged, Core's 4-kind event catalog
stays unchanged, and unmentioned batches remain reaction-free. The deliberate
model-facing `react` tool and `addReaction` transport surface remain.

Source:

- `/packages/dreamux/src/service/dispatcher-core-events/conversation-projection.ts`
- `/packages/dreamux-utils/src/redaction.ts`
- `/packages/dreamux/src/service/agent/service.ts`
- `/packages/dreamux/src/service/agent/runtime-generation.ts`
- `/packages/dreamux/src/platform/home-paths.ts`
- `/packages/channel/feishu-channel/src/cot/adapter.ts`
- `/packages/channel/feishu-channel/src/cot/recipients.ts`
- `/packages/channel/feishu-channel/src/cot/reasoning.ts`
- `/packages/channel/feishu-channel/src/cot/writer.ts`
- `/packages/channel/feishu-channel/src/cot/card.ts`
- `/packages/channel/feishu-channel/src/cot/bytes.ts`
- `/packages/channel/feishu-channel/src/cot/diagnostics.ts`
- `/packages/channel/feishu-channel/src/cot/io.ts`
- `/packages/channel/feishu-channel/src/cot/inbound-correlations.ts`
- `/packages/channel/feishu-channel/src/inbound/reactions.ts`
- `/packages/channel/feishu-channel/src/routing/bindings.ts`
- `/packages/channel/feishu-transport/src/transport/cot.ts`

### Feishu extensions

The Feishu package is the always-loaded built-in plugin `feishu` (mechanism:
[plugins](plugins.md)). Its named `createFeishuPlugin` export is the plugin
factory; the package-root default is the neutral provider factory for configured
`npm:` refs. The plugin
contributes the `feishu` channel provider, so `builtin:feishu` refs resolve as
before, and publishes a `FeishuApi` whose `extensions.register` another plugin
calls from its `hooks.plugin.for('feishu')` tap. Seen on its own, Feishu is a
small plugin system: its own registry, a per-instance lifecycle, and an
instance api handed to each extension. Core only hands the api over.
`createFeishuChannelProvider` stays a named export and builds a provider with
an empty extension registry.

- **Registry.** One per plugin instance. `register` rejects a blank (trimmed)
  extension name, tool name, or card action key; a duplicate extension name; a
  tool name already served to the same caller kind (by a built-in Feishu tool,
  another extension, or another tool of the same extension; the same name for
  a different caller kind is allowed, as the built-ins already do); and a card
  action key equal to a built-in Feishu action (pairing approval,
  `ask_user_question`), another extension's key, or another key of the same
  extension. A blank key would claim every click whose card value carries no
  `dreamux_action`, because the dispatcher reads a missing key as `''`. Every
  error names both sources (a blank name or key names the extension and its
  index instead, since the value itself is not a name). Registration happens
  in the last step of plugin loading, so a collision fails `serve`.
- **Tools and card actions.** Extension tools are appended to the caller's
  `channel-feishu` catalog and dispatched when no built-in tool matches. A card
  action is dispatched by the button value's `dreamux_action` key before the
  built-in handler, and only after the click passes the same access policy an
  inbound message from that person meets (a person the policy does not admit
  never reaches the handler, so a handler checks no clicker of its own); the
  handler may be async but Feishu's callback window is a
  few seconds, so long work must be detached — a card action's `handle`
  returns `{ response, forward? }`: `response` is the card callback's own
  answer, and `forward`, when present, is delivered afterwards, detached, to
  whichever Team or Dispatcher Agent owns the card's conversation (Feishu
  resolves that owner from the card's own message and delivers through the
  same path an ask-user answer's settlement uses; with `forward`, the extension
  states only what to say and the Channel resolves the recipient). Handlers
  receive that Feishu instance's state `S`: two Feishu channels get two
  states. A tool or card action is unreachable until this instance's
  `initialize` has filled that extension's state — the same "no such tool" (or
  unclaimed card action) refusal a caller sees for a name nothing registered,
  covering the window between a session starting and every extension's
  `initialize` completing.
- **Lifecycle.** Per Feishu channel session: `initialize` after the routing
  store loaded (local IO only; of the instance api only `owner` works here),
  `start` after the bot connection is live (the first point outbound calls
  work; timers start here), `close` after new extension tool calls and card
  actions are refused and in-flight work settled, in reverse registration
  order, before the routing store drains. In-flight work includes a running
  `start`, an instance-api `bindTeam` (which writes routing after an awaited
  Core read), and already invoked `submitToBoundTeam` commands, so a close
  landing mid-`start` waits for it and then
  closes what it opened, and no bind lands after the store drained; that
  `session.start()` then rejects with "closed during startup". An `initialize`,
  `start` or card-action throw is logged with `feishu_extension` as "Feishu
  extension <step> failed" and then propagates: an `initialize` or `start`
  throw fails that session like any other start failure, taking that
  Dispatcher's Feishu channel down; a card-action throw reaches the Lark SDK,
  which cannot name its owner. A `close` throw is logged the same way and
  teardown continues. After teardown begins outbound api calls reject as
  aborted; new `submitToBoundTeam` calls instead return `refused/closed` without
  invoking Core. An already invoked command remains tracked and returns its
  actual outcome, including rejection or uncertainty, before drain completes.
- **State root.** `<Feishu plugin's own state dir>/<dispatcher id>/feishu-extensions/<extension>/<channel
  segment>`, not created for the extension. The plugin's own state dir is
  `ServerHost.stateDir`, host-owned and scoped by plugin name alone, handed to
  the Feishu plugin's `server()` and captured there for the extensions
  mechanism to root under; it is a different directory tree from the channel
  instance's `state_root` that `access.json`/`chat-bots.json`/the routing
  document sit under, so an extension cannot overwrite Feishu's own files —
  structurally, not merely by naming convention. `<channel segment>` is the
  same slug-plus-digest of the channel id that the routing document filename
  carries, so two Feishu channels on one Dispatcher never share a directory.
- **Instance api.** Bound to one session lifecycle: `owner(target)` (the Team
  the routing plan says owns the conversation, a topic inheriting its group's
  binding, else `null`), `readMessageRoute`, `bindTeam` (the same validation,
  COT fences, and bound notification as the binding tools, without the
  ownership check), `sendCard` (no idempotency key, no mode; an optional
  `caller` is the MCP caller a tool handler received, which the shared address
  guard needs to place a card with no `replyTo` in a Space chat; the returned
  target is read back from Feishu because a reply lands in the replied-to
  topic), `editCard`, and `submitToBoundTeam`. Input delivery is called from
  `start` onward, including detached post-click work and extension-owned timers.
  The extension supplies the actual target, expected Team, text, source identity
  and optional metadata/reminder. This instance synchronously requires committed
  routing to remain bound to that Team (including inherited topic binding), then
  invokes its existing typed Team command. A mismatch returns
  `refused/binding_changed`; there is no fallback, provisioning, route mutation
  or automatic retry. Rebinding after invocation cannot retarget that captured
  call; the next call sees the new committed route. Core decides concurrent
  Team closure and returns its real outcome.
- **Input-delivery outcome and payload.** `FeishuBoundTeamSubmitOutcome` adds the
  operation's proven no-command `refused` result to `FeishuCommandSubmitOutcome`.
  It does not reuse provisioning's distinct `unsubmitted` result. Command
  submission, duplication, failure, stopping, uncertainty and invocation errors
  retain their existing meaning. `duplicate` is not proof that a prior attempt
  completed: an ambiguous attempt can reserve the same process-local key. The
  key belongs to the recipient and source ID, not the channel/extension instance;
  empty IDs disable deduplication. No cross-restart exactly-once guarantee is
  added. Caller metadata survives, but the checked target owns `source`,
  `chat_id` and `thread_id`. An omitted reminder uses the channel note, a supplied
  note replaces Core's single reminder slot, and an empty note omits it.
- **Input delivery and presentation.** The new operation claims no anchor,
  registers no inbound correlation and opens no pre-admission receipt. It does
  not suppress Core events: an input can render at an existing standing anchor
  under the current COT rules, while no anchor means no invented presentation.
  Detached `forward` keeps ordinary routing, anchor and correlation effects.
  Extensions needing the current-routing callback behavior use `forward`;
  those needing a bound-Team precondition and observable outcome use
  `submitToBoundTeam`. Decision arbitration, deadlines, persistence, retry and
  repaint remain extension-owned; no new business journal or host executor is
  introduced.
- **Doctor.** Extension tools and card actions are listed in the diagnostic line
  of each configured Feishu channel, and only there; with no Dispatcher using a
  `feishu` channel they are not listed. Core gains no Feishu knowledge for it.

Source:

- `/packages/channel/feishu-channel/src/plugin.ts`
- `/packages/channel/feishu-channel/src/extension.ts`
- `/packages/channel/feishu-channel/src/feishu-extensions.ts`
- `/packages/channel/feishu-channel/src/provider.ts`
- `/packages/channel/feishu-channel/src/routing/store.ts`

### Feishu access contracts

The Feishu session classifies raw chat/sender identity before routing or trust
side effects, and current V3 `group.allow_chats` semantics trust exact human
members of a listed group under either non-block policy after the one global
mention gate. Those rules, the pairing-token gate, Owner-only approval card
semantics, and the `/introduce` authority split are owned elsewhere:

- [Feishu pairing access](feishu-pairing-access.md)
- [Feishu introduce](feishu-pairing-access.md)
- [Non-blocking dispatcher inbound](non-blocking-dispatcher-inbound.md)

## Invariants

- A target never crosses the seam: Core is told a `team_name` or nothing at all.
- A `p2p` target is never bindable.
- Assistant text alone is never a channel delivery contract. A runtime that
  should answer visibly in the source channel must call a provider-owned channel
  tool; tool failures return as MCP errors and are logged, and core holds no
  durable outbound retry queue.
- Core state must not grow a persisted conversation-display presentation, a
  reaction ledger, or an inbound message queue. Inbound de-duplication and
  presentation state are process-local provider facts unless a Feishu domain page
  says otherwise.
- Core must not implement a Feishu-specific tool handler, and must not re-derive
  a Channel routing fact out of Channel data — that is what its removed egress
  gate was.
- Every routing ownership precondition is enforced inside the commit that
  persists it, and no external call is in flight while the commit tail is held.
- Nothing durable exists for provisioning work in flight.
- Adding a `ChannelCoreEvent` kind means adding it to the sealed catalog; an
  unlisted kind is dropped and logged, never delivered and never thrown.

## Regression Traps

### Open metadata keys are data properties

**Trigger:** reconstructing caller-selected metadata with dynamic assignment
onto a plain object. An own `__proto__` key from JSON or a computed property
hits the inherited setter and is silently lost before Core receives it.

**Rejected direction:** adding a prototype-key guard or denying the key. Preserve
open own entries with `Object.fromEntries`, as the submission reader and redactor
already do. The operator settled property preservation, not prototype-chain
validation; the task record retains that historical ruling.

Source: `/packages/channel/feishu-channel/src/feishu-extensions.ts`,
`/packages/dreamux/src/service/agent/channel-submission.ts`,
`/packages/dreamux-utils/src/redaction.ts`.

### `thread_id` is the only topic key

Feishu topic routing keys on `message.thread_id` and nothing else. `root_id` and
`parent_id` remain diagnostic reply ancestry and must never independently enable
topic routing or substitute for a missing `thread_id`. A group message carrying
that identity remains a topic in either thread or chat message format; current
format affects only automatic provisioning eligibility. Every non-empty inbound
`thread_id` is also included in the opaque display attrs rendered into the
model-visible `<channel>` envelope. A message without that field remains a chat
target, even when reply ancestry is present.

The egress side has no `thread_id` selector to key on in the first place: the
`reply` tool takes `chat_id` and an optional `message_id`, never a bare thread
selector, and Feishu's own reply-to-message API is what lands the send in the
right topic when a `message_id` names one — there is no separate topic-key
concept to keep in step with the ingress side (see *The `reply` tool trusts the
`chat_id`/`message_id` it is given* above for the one case this Channel does
narrow).

Source:

- `/packages/channel/feishu-channel/src/inbound/target.ts`
- `/packages/channel/feishu-channel/src/cot/adapter.ts`
- `/packages/channel/feishu-transport/src/parse/content.ts`

History: [/.agents/tasks/channel/README.md](/.agents/tasks/channel/README.md)

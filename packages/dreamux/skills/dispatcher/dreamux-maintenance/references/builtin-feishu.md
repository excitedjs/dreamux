# Current `builtin:feishu` Channel Config

Accepted `dispatchers[].channels[].config` fields:

- `app_id`: required non-empty string identifying this Channel config;
- `app_secret`: required non-empty string authenticating the Feishu app;
- `card_mode`: optional `"interactive"` or `"post"`, default `"interactive"`.
  Only the `reply` tool uses it to choose a fill-width Card JSON 2.0 Markdown
  card or one native rich-text `md` node. Channel-authored notices, question/binding cards,
  explicit cards and COT stay interactive. Any other value
  fails config loading with a `card_mode` diagnostic.
- `cot`: optional object with one switch, `reasoning` (boolean, default
  `false`). When `true`, the Channel shows the runtime's native reasoning
  blocks on its COT cards in `verbose` mode (not in `on` or `off`), each headed
  once by `Thinking...`, with card updates paced to at most one append every
  500 ms. When `false` or absent, reasoning is not displayed; final answers,
  tool rows, and every other card element are unchanged. This switch does not
  stop any runtime from producing reasoning — it only controls this Channel's
  display.
- `unmentioned_cooldown_ms`: optional non-negative integer (milliseconds),
  default `60000` (1 minute). Controls the channel-global minimum interval
  between consecutive aggregated unmentioned human group flushes per
  conversation when effective `require_mention` is `false` (`0` disables
  cooldown while keeping debounce). Individual whole-group bindings may override
  this via `bind_channel` (`unmentioned_cooldown_ms`). Any non-integer or
  negative value fails config loading with an `unmentioned_cooldown_ms`
  diagnostic.

There are no credential defaults. An absent or empty `cot` object means every
switch is off; a `cot` or `cot.reasoning` value of the wrong type fails config
loading rather than being ignored.

## Reply Images and Artifacts

In either reply mode, closed top-level `mermaid` fences containing supported
`flowchart` or `graph` diagrams render inline as PNGs. Use an outer example
fence or a text fence to retain literal source. Other diagram types and
incomplete fences remain source. Local render errors preserve the affected
source. Platform image-upload errors fail the reply. Chinese glyphs require
suitable installed system fonts.

Use `![alt](/absolute/path)` in reply Markdown to upload a daemon-readable
local image inline. Paths use the daemon's native platform, including Windows
drive and backslash UNC paths. Markdown escaping applies: prefer
`![alt](<C:/images/shot (1).png>)` for a Windows drive path with spaces, or escape
backslashes in Markdown. Actual image nodes are rewritten to image keys before
presentation/splitting. Code examples and remote/image-key references stay
untouched, including `//...` protocol-relative URLs on Windows.
`reply.artifacts` optionally lists non-image native local absolute paths;
relative paths and `file:` URLs are not accepted.
All uploads finish before any chat message; text sends first, then downloadable
native file messages in array order, including MP4 without preview. MP4 and OPUS
artifacts upload as `stream` to match native file delivery. The result's
`message_ids` includes text and file messages in that order. Read/upload failure
sends nothing; later send failure stops and returns a structured reply-tool
failure with the platform error and all earlier text/file IDs. A send exception
before any receipt retains its thrown behavior. There
is no root allowlist, image argument, media-cover generation or delivery ledger.

## Feishu-Owned Routing State

The built-in Feishu Channel owns which conversation reaches which Team, its
collaboration-space provisioning policy, which documents' comments reach which
recipient, optional whole-group binding overrides (`trust_group`,
`require_mention`, `unmentioned_cooldown_ms`), and optional explicit COT
display mode preferences (`cot_preferences` per Team and `dispatcher_cot_mode`
for the Dispatcher). All of them live in one
server-owned document per configured channel at
`~/.dreamux/state/<dispatcher-id>/feishu-routing.<channel-slug>.<digest>.json`,
where the slug and digest are both derived from the configured channel `id`.
`FeishuRouting` owns construction, loading, writes, and drain of this store.
It loads before event subscriptions or extensions start and drains after
extensions close.

- It is fully server-owned. Do not edit, copy over, synthesize, or delete it as
  an operational repair, and do not hand-write a binding into it.
- Change it only through the Channel's own MCP tools (`bind_channel` /
  `unbind_channel` for one conversation, `bind_collaboration_space` /
  `unbind_collaboration_space` for provisioning policy, and
  `subscribe_document` / `unsubscribe_document` for a document whose comments
  reach the caller) and the `/cot` slash command for COT mode preferences.
  `list_bindings`, `get_collaboration_space`, `list_collaboration_spaces`, and
  `list_subscriptions` read it.
- A bind names an existing, open Team; Dreamux refuses a bind to a missing or
  closed Team and writes nothing. Dissolving a Team invalidates its routes,
  drops its document subscriptions, and removes its `cot_preferences` entry in
  the same commit.
- A whole-group (`target.kind === "group"`) binding row may carry optional
  boolean `trust_group` (`true` only; omitted when off), optional boolean
  `require_mention` (omitted when inheriting `access.json`
  `group.require_mention`), and optional non-negative integer
  `unmentioned_cooldown_ms` (`0..2147483647`, omitted when inheriting channel
  config `unmentioned_cooldown_ms`), set through `bind_channel`. All three are
  rejected on topic bindings, access-loosening patches are refused under
  `group.policy: "block"`, omitted values are preserved on same-Team rebinds,
  reset to defaults when binding a different Team without passing them, and
  removed automatically when the route is unbound or the Team dissolves.
- Optional `cot_preferences` is a `Record<string, "off" | "on" | "verbose">`
  map (omitted on disk when empty) storing explicit `/cot off|on|verbose`
  overrides per Team name, and optional `dispatcher_cot_mode`
  (`"off" | "on" | "verbose"`, omitted when unset) stores the explicit override
  for the Dispatcher. When absent for a Team, COT cards default to `off` if any
  binding owned by that Team has `trust_group === true` or effective
  `require_mention === false`, and `verbose` otherwise; the Dispatcher defaults
  to `verbose`. Malformed `cot_preferences`, `dispatcher_cot_mode`, or
  malformed/non-group `trust_group`/`require_mention`/`unmentioned_cooldown_ms`
  fields fail routing initialization loud.
- A chat carries either a whole-chat binding or a collaboration space, never
  both, because a whole-chat binding claims every topic under it that has no
  binding of its own and would leave a space's new topics without a Team of
  their own. A topic's own exact binding always wins over the whole-chat one.
  `bind_channel` refuses a chat a space is registered on, and
  `bind_collaboration_space` refuses a chat already bound as a whole; each
  names the conflict and writes nothing. Unbind the one you do not want first.
  Binding a single topic is unaffected — that is the row a space installs as
  it provisions.
- A document that already holds both still loads and the channel still starts;
  the rule is enforced on writes, not at startup. Such a chat keeps routing the
  way it has been — every topic under it that has no binding of its own answers
  to the whole-chat Team, and new topics get no Team of their own — until the
  whole-chat binding is released. Nothing has to be rebuilt or hand-edited.
- Saved topic bindings answer independently of the group's current message
  format. An ordinary group can switch between thread and chat message format
  at any time; that switch changes only whether an unbound topic may receive a
  new Team automatically. In chat message format a registered space stays
  registered, every saved topic binding — provisioned or hand-bound — keeps
  reaching its own Team, and its unbound threads reach the Dispatcher instead
  of being provisioned. Switching back to thread message format restores
  automatic provisioning without re-registering the space. None of this is a
  repair case: do not hand-edit the document over a format switch.
- A document subscription belongs to whoever created it — a Team, or the
  Dispatcher Agent. Neither recipient can create or remove another's, and
  `list_subscriptions` shows the caller's own rows only. Subscribing refuses a
  document the bot cannot see, and nothing is written for it.
- A row stores the document's own token, so a wiki page subscribed by its URL is
  stored as the document that node holds. If the bot's access to the node is
  later revoked, that URL can no longer name the row and `unsubscribe_document`
  refuses it; pass the `file_token` `list_subscriptions` shows instead. Do not
  hand-edit the row out.
- A comment on a document nobody follows reaches the Dispatcher Agent when it
  @-mentions the bot and the commenter is in the gate's `allow_users`; it is
  dropped and logged otherwise. That delivery writes no subscription row, so it
  changes nothing in this file — adding the commenter to `allow_users` is an
  access-state change, made through the pairing flow, not here.
- A document this Dreamux version cannot read fails loud at channel start,
  naming the file.
- Each binding must have a string `team_name`. A missing or non-string value
  fails routing initialization before event subscriptions start. Unknown fields
  remain tolerated; an absent `root_message_id` is accepted and read as `null`.
- A topic-kind binding also carries the message id its cards reply under
  (`root_message_id`). Automatic provisioning sets it when it binds; a manual
  bind through `bind_channel` or an extension starts without one, and the
  Channel fills it in itself — once, from the first message accepted in that
  topic, or from Feishu when a card needs it first. It never replaces a value
  that is already there. The Channel never reports or accepts it through a
  tool; it is not an operator-facing fact and there is nothing to repair if it
  is absent.

## Feishu Peer-Bot Trust State

The built-in Feishu Channel tracks which peer bots it has passively observed
or been introduced to trust, per chat, in one server-owned file per dispatcher
at `~/.dreamux/state/<dispatcher-id>/chat-bots.json`.

- It is fully server-owned. Do not hand-edit it.
- Loaded at the session's first peer-bot operation (a passive bot message,
  `/introduce`, or a bot-added membership event), not at channel start, and
  held in memory for the life of the session from then on. A change made to the
  file while the channel is running is not read, and the session's next write
  commits the held value to the whole file without re-reading it, so it
  discards that change; the same holds for the routing document. An unreadable
  or corrupt file degrades to an empty store rather than failing the channel's
  start or any operation, since peer-bot discovery is not security-critical the
  way `access.json` is.

## Feishu Extension State

Another plugin may register a Feishu extension: extra `channel-feishu` tools,
card actions, and a lifecycle that runs with each Feishu channel. Each
extension owns
`~/.dreamux/state/plugins/feishu/<dispatcher-id>/feishu-extensions/<extension>/<channel-slug>.<digest>/`,
one directory per configured Feishu channel, where the slug and digest are the
same ones the channel's routing document filename carries. This root is the
Feishu plugin's own state directory (`state/plugins/feishu/`, a plugin-scoped
directory Core hands to every plugin), not the dispatcher's Feishu channel
state — it is a different directory tree from `access.json`/`chat-bots.json`/
the routing document, so an extension cannot land among Feishu's own files.
The Feishu extension registry binds the plugin directory during server
initialization and derives each session's extension path from it. Extension
runtime state is held separately per channel session.
Feishu passes the path and does not create it; the contents belong to that
extension. Do not edit, copy over, or delete it as an operational repair.

`dreamux doctor` lists each extension's tools and card actions on the
diagnostic line of each configured Feishu channel, and only there: with no
Dispatcher using a `builtin:feishu` channel, extensions are not listed. A
Feishu extension that fails to initialize or start fails that Feishu channel's
start.

## Collaboration-Space Identity At Team Creation

A Collaboration Space's configured `identity` stays exactly as the operator set
it in the routing document; the Channel never rewrites it. When the Channel
automatically provisions a Team for a topic in that space, it creates the Team's
leader with that identity followed by guidance that names the bound chat's
`chat_id` and the `message_id` of the message that triggered the Team, and tells
the leader to pass that `message_id` to `reply` when no other is visible. An
absent space identity creates the Team with the guidance alone. The guidance
belongs to that Team's own leader identity from then on; a Team created or bound
by hand has none.

The Channel also resolves an omitted address itself, as a second line: any
message an agent sends into a Collaboration Space chat with no `message_id` —
`reply`, `ask_user_question`, or an extension's card sent with its caller —
lands under the caller's own bound topic's persisted `root_message_id` (see
the binding row above) when exactly one such topic exists with one, and is
refused with an instruction to pass a `message_id` otherwise. To change the
configured identity, use `bind_collaboration_space`; do not hand-edit either
document.

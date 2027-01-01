# @excitedjs/feishu-channel

This package is the built-in Feishu plugin for Dreamux: its named `createFeishuPlugin` export is
the plugin factory, and the plugin contributes the Feishu `ChannelProvider`
(alias `builtin:feishu`, issue #209 slice 5) and publishes the Feishu extension
api. It sits between
`@excitedjs/feishu-transport` and `@excitedjs/dreamux`, implements the neutral
`@excitedjs/dreamux-types` `ChannelProvider`/`ChannelSession` contract
and stays independent of Dreamux core.

## Responsibilities

- Own Feishu channel semantics above raw Lark JSAPI calls: the live channel
  session (bot start/close) and access/trust behavior (the gate + chat-bots
  store, read/written under a host-supplied state dir).
- Own the Feishu MCP tool surface and its caller-scoped catalogs: `reply`,
  `react`, `list_chat_bots`, `ask_user_question`, the routing tools
  (`bind_channel`, `unbind_channel`, `list_bindings`), the collaboration-space
  policy tools, and the document-subscription tools (`subscribe_document`,
  `unsubscribe_document`, `list_subscriptions`), plus their parsing and
  handlers. A name may appear twice with different authority — the Dispatcher's
  `bind_channel` names any Team, while a TeamLeader's has no `team_name` field
  and binds only its own lease Team (whole-group binds may rebind a chat
  previously routed to another Team unless setting access options on a chat
  with another Team's exact topic, while topic binds and `unbind_channel`
  remain restricted to unbound or self-owned routes via `requireOwner`) —
  because the catalog a caller is offered _is_ the authorization. Both
  `bind_channel` definitions accept optional whole-group `trust_group`,
  `require_mention`, and `unmentioned_cooldown_ms` overrides (refused on
  topic-only binds; access-loosening patches are refused under
  `group.policy: "block"`), stored on the binding row itself and applied to
  targets matching the whole-group binding or exact topics owned by the same
  Team (never onto another Team's exact topic bindings), so rebinding to a
  different Team without passing them resets them to defaults rather than
  inheriting the previous Team's settings, and unbinding or Team dissolution
  removes them without touching `access.json`.
  The document tools need no second definition for the same reason: none of them
  takes a recipient, so the caller is the recipient and can reach nobody else's
  rows. Core owns only the stdio transport; see Boundaries.
- Own where a Feishu conversation is routed: the durable per-channel binding
  document, hierarchy and fallback, stale-binding cleanup, and the automatic
  collaboration-space provisioning that composes ordinary `team.create` and
  `team.submit` Commands. A provisioning run that produces no recipient is
  answered in the triggering conversation with a fixed failure notice; it is
  never re-routed to the Dispatcher Agent. The same document holds which
  documents' comments reach which recipient, because a Team closing removes
  both in one commit.
  Validate a manual bind against Core through the typed `FeishuCoreCommands`
  client first: a missing or closed Team is refused with a public failure and
  mutates no routing state. The routing document holds one invariant of its
  own — a chat carries either a whole-chat binding or a Collaboration Space,
  never both — stated on `FeishuRoutingDocument` and refused at both writes
  that could break it, each inside its own commit, so every caller meets it.
  Binding a single topic is unaffected, which is what provisioning installs.
  A dissolved Team's routes are invalidated from `team.state` with `status: closed`.
- Own the Feishu slash-command surface. A human message whose leading text
  (after mentions) starts with a known `/command` token is executed here; it is
  never delivered to any agent runtime, and no agent is asked to render the
  reply. Commands live in one table in `feishu-slash-commands.ts`, with parsed
  arguments, usage, and a summary; `/help` renders that table. `/bind` routes the
  containing chat and lets the binding operation announce in the requesting
  conversation. Adding a command must not add a dispatch site.
  A group message must @-mention the bot to count as a command, and only the
  ordinary delivery authorization gates it — there is no separate command
  permission. `/cot [off|on|verbose]` sets the Feishu COT progress card mode per
  bound Team (persisted in `FeishuRoutingDocument.cot_preferences`, omitted when
  empty, cleaned up in `forgetTeam`) or for the Dispatcher in DM/unbound groups
  (persisted in `FeishuRoutingDocument.dispatcher_cot_mode`; unprovisioned
  Collaboration Space topics refuse `/cot`). Without an explicit override, Teams
  owning any binding with `trust_group: true` or effective
  `require_mention: false` default to `off`, while ordinary Teams and the
  Dispatcher default to `verbose`; explicit `/cot` overrides always take
  precedence. `on` renders the allowlisted brief progress projection (omitting
  private reasoning, raw tool arguments/results/summaries, raw assistant text,
  raw input content, and raw turn-end reasons) and `verbose` renders full COT
  details. When a recipient's effective COT mode is `off`, explicit `@-mentioned`
  group messages and direct messages (`p2p`) use `FeishuInboundReactions`
  (`Get` → `OnIt` add-then-cancel, cleared on targeted `message_id` reply, on a
  reply omitting `message_id` for settled `OnIt` / uncertain `Get` receipts
  while preserving still-in-flight pre-admission `Get`, on proven non-turn
  submission, `/cot on`, `/cot verbose`, Team close, or session close — see
  `.agents/domains/channel.md` — leaving standing reminders unchanged and
  unmentioned batches reaction-free).
  `/bind` and `/cot` reject unsupported flags and extra arguments before
  mutating state. Unmentioned ordinary human group messages under effective
  `require_mention: false` are aggregated/throttled per conversation by
  `FeishuUnmentionedGroupBatcher` (`unmentioned_cooldown_ms` default `60000` ms,
  overridable per whole-group binding) with `UNMENTIONED_GROUP_CHANNEL_REMINDER`,
  while unbound topics drop unmentioned messages
  (`group_unbound_topic_not_mentioned`).
- Normalize inbound Feishu content into agent-facing channel results.
- Keep Mermaid rendering in agent reply preparation. The worker returns
  PNGs in memory and runs only for supported fences. A local rendering
  failure retains source. An upload failure must reach the caller.
  The Channel requests fill width only for ordinary interactive replies.
- Own document-comment delivery: one submission per subscriber, fanned out
  concurrently. The event payload carries no text, so a delivered event reads
  the comment it names once — its own body, and where in the document it is
  anchored — under the same bounded deadline as the commenter's name lookup; a
  failed or empty read delivers `<content />` rather than dropping the event. A
  comment delivers in the same envelope shape a chat message does: the facts
  that address it are `attrs` Core renders on the start tag, and the body is the
  `<quote>` / `<content>` blocks alone. Where the comment is anchored is on the
  envelope, not fetched: `anchor` (Feishu's own `is_whole`, absent when the
  comment could not be read at all), `anchor_id`, and `anchor_deleted` only when
  Feishu says the content is gone. `<quote>` is the preview Feishu shortens, and
  its note says so — the anchored content itself is `anchor_id` and lark-cli's
  to read, because one anchored part can be larger than every comment on it. A mention inside a comment renders as the
  same `<at user_id="…">` element a chat mention does — one function in
  `inbound/render.ts` writes it for both, so the two cannot drift. A subscribed document runs no access gate — the subscription is
  already the recipient's own authorization — and a subscriber whose Team is
  proven gone loses its own row and nobody else's. A comment no subscription
  claims splits on the mention: an @-mention from a commenter in the gate's
  `allow_users` reaches the Dispatcher Agent and writes no row, and everything
  else is dropped and logged.
- Download inbound attachments after the host access gate allows delivery.
- Own attachment cache layout, path sanitization, permissions, retention, and
  cleanup policy.
- Generate honest structured metadata and diagnostics when a resource is not
  downloaded. Inline XML exposes only its bounded key and the fixed
  `not_downloaded` status, without embedding a tool command or detailed reason
  in the Channel prompt.
- Serialize the Channel-owned inner inbound body, including `<attachment>`
  blocks, and supply display attributes plus faithful text to whichever submit
  Command names the recipient — `team.submit` for a bound Team,
  `dispatcher.submit` for the Dispatcher Agent.
  Core renders the outer `<channel source="feishu" …>` envelope; no agent
  runtime sees a Feishu concept.
- If the channel ever needs to parse model/channel-specific markup, keep that
  deserialization here rather than in `@excitedjs/feishu-transport`.

## Boundaries

- Do not import the Lark SDK directly. Use `@excitedjs/feishu-transport` for
  platform calls. Do not import `@excitedjs/dreamux` core.
- Allowed dependencies are `@excitedjs/dreamux-types`, `@excitedjs/dreamux-utils`,
  `@excitedjs/feishu-transport`, `yargs-parser` for slash-command arguments,
  and `pele` and `@resvg/resvg-js` in the
  flowchart worker. Pure neutral helpers (atomic writes, OS primitives, config
  validation) go to `@excitedjs/dreamux-utils` — channel
  source may import from there but may not add new host-owned path/layout/socket
  contracts into dreamux-utils (see `dreamux-utils/src/os.ts` header for the
  primitives-vs-contracts boundary).
- Do not own dispatcher lifecycle, agent process supervision, thread state,
  admin socket handling, or Team lifecycle. Routing and binding state are this
  package's, but a Team's existence, status, and dissolve are Core's: ask
  through the `invoke` port, never mirror Team state locally. The generic MCP
  transport — the one Agent-facing stdio shim and its two infrastructure
  Commands — stays in `@excitedjs/dreamux`; this package supplies caller-scoped
  tool catalogs and handlers. The host supplies the bot secret/app id and the state/cache dirs;
  the package reconstructs no Dreamux host layout/path contract.
- Do not write private Feishu identifiers, internal domains, operator paths, or
  real resource keys into committed fixtures or docs.
- Do not make download failure look like success. If no local readable file
  exists, render `status="not_downloaded"` with the escaped key; retain the
  short reason in structured diagnostics, not inline XML.

## Session Resource Ownership

The session composes and closes its actual owners. `FeishuTeamSubmitter` owns
liveness, pending inbound COT correlation registration/release, and Core
admission (`FeishuCotAdapter.onInput` claims the matching anchor and moves the
recipient onto it when Core publishes `teammate.input`). `FeishuInboundRouter`
owns delivery fallback, slash routing, and
the reply root an accepted topic message teaches its route.
Provisioning retains its first submission inside the guarded per-target run;
waiters await that submission before reading the new binding.
After its bind commits, provisioning passes the committed previous exact and
effective serving Teams and reply root to `FeishuBindingOperations`. That owner retires a displaced Team's
presentation before claiming and announcing the new Team, just as manual bind
does. Same-Team binds do not release the route; failed commits affect no display.
Removing an exact topic route retires its old presentation, then permits new
submissions through any committed parent fallback. A standing anchor keeps the
serving route that produced it; a later bind never rewrites that provenance.

`FeishuCoreCommands` holds the invoker installed after routing loads. COT holds
the constructed transport client and the session lifecycle. Outbound owns
where every send lands, so `reply`, `ask_user_question`, extension cards and the
Channel's own notices share one address rule, and owns tracked binding
notifications, including asking Feishu for the root of a topic whose route has
none and dropping the notice only when that cannot say.
Card actions own question sends and expiry delivery/repaint, observing the
ask-user registry's local expiry emitter, and admit each ask-user or extension
click through the access gate (`FeishuAccess.decide`, nothing committed)
before it changes anything; pairing approval is checked as the App Owner
instead. Tool handlers use one owner view,
map their own results, and enter the same MCP lifecycle fence for built-in and
extension calls. No bot/transport factory override is exposed.

`FeishuBindingOperations.presentCommittedBind` owns the shared post-commit
presentation for manual and provisioned binds: release a displaced Team before
claiming the new route, send the bound card and offer its first anchor. A receipt
at the bound target uses the committed root. A manual alternate receipt keeps
its own topic root or invoking message fallback and never anchors the bound Team.

`FeishuRouting` constructs its own store from dispatcher/channel identity and
state directory. The session initializes routing before installing its Core
invoker, event subscription, or extensions, and closes routing after extension
teardown so outstanding route commits have drained. Routing owns the same
owner-only directory check, no-op update policy, and document schema.

`FeishuAccess` privately holds the access store. Gate decisions, pairing writes,
approvals, pre-gate policy reads, and document-comment trusted-user checks all
use that same authority; message transport remains inbound-owned.

## Feishu Extensions

The plugin publishes `FeishuApi` as its plugin `api`; other plugins register
`FeishuExtension`s through it while plugins load (`extension.ts` holds the
contract, `feishu-extensions.ts` the registry, the per-session lifecycle, and
the instance api).

- `register` rejects a duplicate extension name, a tool name already offered to
  the same caller kind (built-in or another extension), and a card action key
  already claimed (`approve_pairing`, the `ask_user_*` keys, or another
  extension), naming both sources.
- Extension tools join the provider's caller-scoped catalog and are served by
  the same session MCP capability after the built-in lookup misses. Extension
  card actions are matched on `dreamux_action` before the built-in handler.
- Per session: `initialize` runs last in the session's `initialize`, `start`
  after the bot started, and `close` in reverse order during teardown, after
  in-flight work settled and before the routing store drains. An
  `initialize`/`start` throw fails the session; a `close` throw is logged.
  Extension tool calls are refused once the session stopped taking calls and
  are tracked, so teardown waits for them.
- `submitToBoundTeam` is how an extension delivers input of its own — after a
  click, or from a timer — without a card callback or a Core port: the session's
  own invoker sends `team.submit`. `expectedTeamName` is the precondition and
  the whole recipient set, checked against committed routing (a topic counts its
  group's binding); the session never provisions, falls back, drops a stale
  route, or retries. The checked `target` is authoritative for the payload's
  `source`/`chat_id`/`thread_id`, so caller `attrs` cannot restate them or
  invent a thread for a conversation that has none. The answer is Core's actual
  admission result, not a boolean; `refused` is separate in kind and proves no
  Command was sent (`closed` once the instance is closing, `binding_changed`
  when the binding no longer matches). The call claims no presentation anchor
  and opens no receipt — Core's own event for the input renders at whichever
  anchor already stands. Closing refuses new calls; a Command already sent is
  tracked and still returns its real outcome. Calling it before `start` is not
  supported.
- Each extension's state root is
  `<this plugin's own state dir>/<dispatcher id>/feishu-extensions/<extension>/<channel segment>`,
  where the channel segment is the same slug and digest the routing document
  filename carries (`channelPathSegment`). The plugin's own state dir comes
  from `ServerHost.stateDir`, bound to the shared extension registry by
  `plugin.ts`'s `server()` before any session initializes — not the
  channel instance's `state_root` that `access.json`/`chat-bots.json`/the
  routing document sit under, so an extension cannot reach those files even
  by construction, structurally rather than by naming convention alone.

## Owner-Only Pairing Approval Card

The Feishu pairing flow is an interactive-card approval flow, not a
model-visible approval tool.

Requirements:

- When an untrusted sender reaches a `pairing` gate path, send an interactive
  approval card. Do not send or expose a pairing code in user-visible text.
- The card must carry the opaque pairing token only in the button value under
  `dreamux_pairing_token`. The token must not appear in card text, toast text,
  specs, fixtures, or logs committed to the repo.
- The Feishu MCP surface must not include an `access` tool. Keep approval out
  of the agent/model tool list; `src/tools/registry.ts` holds the whole Feishu
  MCP surface, and no caller's catalog in it carries an approval tool.
- Only the Feishu App Owner may approve. Resolve owner identity through the
  transport-owned Feishu application API wrapper, then compare the click
  operator's open_id with the creator/owner open_id values returned there.
- Non-Owner clicks must return a toast only:
  `只有 App Owner 才有权限点击批准授权`. They must not mutate `access.json` or
  update the card.
- Owner clicks approve the hidden token through the session's held access
  owner's serialized update queue. Approval adds the pending requester to
  `allow_users` and removes the pending entry.
- A successful click must respond through the official card callback ACK shape:
  `{ toast, card: { type: "raw", data: <green success card> } }`. Do not use
  ordinary `im.v1.messages.patch` from the click handler, and do not return a
  bare `{ card: <raw card> }` wrapper.
- The success card must be green, must not contain the token, and must not
  expose raw Feishu ids.
- Visible card copy must use Feishu card i18n fields so the client displays a
  single language. Default copy is Simplified Chinese; `en_us` carries the
  English copy. Do not concatenate both languages into one visible string.
- The approval card must @-mention the requester with the Feishu card
  Markdown `<at id="open_id"></at>` form so the Owner can see who requested
  access.

Design constraints:

- `allow_users` remains authoritative for P2P and untrusted `follow-user`
  sender paths. After the mention gate and human `block` gate,
  `group.allow_chats` authorizes exact humans in trusted `allowlist` and
  `follow-user` chats without consulting `allow_users`.
- App Owner identity is checked only in the card action handler; it is not an
  implicit gate bypass. An Owner pairs only when it reaches an untrusted
  sender-gated pairing path. An exact-human Owner in a trusted chat delivers
  directly under that chat's authority and does not pair.
- Keep card rendering in `cards/pairing.ts`, gate state transitions in
  `access/gate.ts`, and access-state transitions in `access/index.ts`'s
  `FeishuAccess`. Inbound asks for policy and gate decisions, sends the card or
  existing-card reference outside the store queue, and records the successful
  send through `recordPairingPrompt` or `refreshPairing`. The owner loads lazily
  and merges against its latest committed state. Turning an approved token
  into an `allow_users` entry is
  `FeishuAccess.approvePairingByToken`, beside the loader the class builds its
  own held `TransactionalStore` with — the one access-state mutation that
  answers a card click rather than a gate decision. Transport code owns only
  thin Feishu SDK wrappers such as card send and owner lookup. Bot display
  names come from the
  transport's runtime bot info (`/open-apis/bot/v3/info` `app_name`); if
  missing, the channel falls back to the neutral `Dreamux bot` label.
- Any change to this flow must preserve the restored behavioral assertions in
  [pairing-card tests](tests/feishu-pairing-card.test.ts) for card content and
  approval acknowledgements, [gate tests](tests/feishu-gate.test.ts) and
  [introduce tests](tests/feishu-introduce.test.ts) for sender access and owner
  routing, and [pairing commit tests](tests/pairing-commit.test.ts) for
  send-before-save, expiry and concurrent approval. Update the transport tests
  for new SDK wrappers and
  `.agents/domains/feishu-pairing-access.md` when the contract changes.

## Attachment Message Contract

Keep the core attachment block short and stable:

```xml
<attachment path="/abs/cache/debug.zip" />
```

For fallback:

```xml
<attachment status="not_downloaded" key="FILE_KEY" />
```

These are the complete inline shapes. Do not add type, name, key, status, or
reason to a downloaded element, and do not add type, name, path, or reason to a
non-downloaded element. `FormattedFeishuAttachment`, diagnostics, and neutral
runtime attachments retain the applicable structured facts.

## Upstream / Downstream Contract

- Upstream: `@excitedjs/feishu-transport` low-level Lark operations.
- Intended downstream: `@excitedjs/dreamux`. Since issue #209 slice 5, Dreamux
  depends on this package at runtime again: `@excitedjs/dreamux` declares it as
  a dependency and always loads this package's `createFeishuPlugin` export as the built-in
  `feishu` plugin. The plugin contributes the channel provider under the name
  `feishu`, which is what `builtin:feishu` resolves to. The package
  stays `shouldPublish: true` so the published manifest can resolve it — the
  issue #97 failure mode.
- Dreamux may provide cache roots, limits, and logging hooks, but the channel
  owns how resources are downloaded, cached, represented, and degraded.

The package-root default remains a neutral ChannelProvider factory for existing
`npm:@excitedjs/feishu-channel` configuration. Named plugin construction shares
one registry between its contributed provider and extension API.

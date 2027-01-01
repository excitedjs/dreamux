# Product Behavior Catalog

This catalog names Dreamux's user-visible behavior: what an operator or an
agent actually experiences, stated independently of implementation. It exists
so that a change to product behavior is always made **knowingly** — surfaced as
an explicit requirement decision for the operator — instead of disappearing as
a refactor side effect.

It is not a freeze list. Any entry can change when the operator decides it
should; refactors routinely rewrite everything beneath these behaviors. The
rule this catalog serves is the existing one: a refactor that changes
observable behavior is a requirement change. During any contraction or
refactor, diff the change against this catalog and list every touched entry in
the task record; that list is the seed of the feature-loss ledger.

Entries carry the story ("who does what and sees what") plus a pointer to the
deciding record. When you find user-visible behavior missing here, add it in
the same change that touches it.

## Channels and routing

- **A Feishu binding requires a Team name at load.** A missing or non-string
  `team_name` fails routing initialization. Unknown fields remain tolerated and
  older bindings without `root_message_id` retain their accepted `null` default.
  (Requirement: [selected PR #453 decisions](/.agents/tasks/architecture/apply-pr453-review-decisions/requirement.md).)

- **The Channel is the operator's doorway.** There is no Web UI or TUI; all
  user interaction reaches Dreamux through a Channel. The Channel's product
  responsibility grows over time; "minimize the Channel" can only ever mean its
  core-facing interface, never its user-facing capability.
- **A binding is an expected route, not an assertion.** Binding a conversation
  target to a Team stores `(channel instance, opaque provider meta) → team`.
  The target may not exist yet and is never verified against the external
  platform; a wrong meta simply never matches. Bindings are Channel-owned.
  (Decision: [minimize-provider-boundaries](/.agents/tasks/architecture/minimize-provider-boundaries/README.md).)
- **Unbound input reaches the Dispatcher Agent.** A conversation with no
  binding is not an error and not dead air — the Dispatcher Agent is its
  recipient. (Domain: [channel](/.agents/domains/channel.md).)
- **Unbinding leaves the Team alive; teams without bindings are normal.** An
  unbind deletes only the route. A Team with no binding is an everyday state
  needing no orphan governance; a later message on that conversation simply
  creates or selects another Team. Dissolving a Team cancels all bindings that
  point at it.
- **Reply presentation is configured per Feishu channel.**
  `dispatchers[].channels[].config.card_mode` accepts `interactive` (the
  default) or `post`. Only the agent's `reply` tool uses the setting. The
  default uses fill-width Card JSON 2.0 Markdown. `post` holds the same authored
  Markdown in one native rich-text `md` node. Inline
  `<at user_id="ou_example">Example</at>` mentions stay as written, with no
  separate mention-list argument. Headings and tables stay Markdown rather
  than becoming card titles or native tables.
  A supplied `message_id` addresses the original conversation. One body is one
  message when its serialized content fits 28 KiB; larger bodies split in
  order, preserving Unicode clusters, code fences, and table headers. An
  indivisible oversized table row produces a size error. Channel-authored
  notices, explicit cards, question/binding cards and COT stay interactive.
- **Replies render supported flowcharts inline.** In either reply mode, closed
  top-level `mermaid` fences containing supported `flowchart` or `graph`
  diagrams become inline PNGs in their original positions. Missing blank
  lines separate them from adjacent tables, code and other blocks. Only
  images in the original Markdown can trigger local file reads. An outer example
  fence or text fence keeps source literal. Other diagram types and incomplete
  fences remain source. Local render failures preserve the affected source.
  Platform image-upload failures fail the reply. Chinese glyphs depend on
  suitable system fonts.
- **Replies deliver local images and non-image artifacts.** Actual Markdown
  images with native local absolute destinations are uploaded and their
  destinations replaced with image keys before either reply envelope is measured. Code
  examples, ordinary links, remote images and existing image keys are left
  alone, including protocol-relative `//...` URLs on Windows. Windows drive
  and backslash UNC paths are supported; Markdown escaping still applies, so
  prefer an angle-bracket destination such as `<C:/images/shot (1).png>` for a
  drive path with spaces.
  Optional `artifacts` takes native local absolute paths; all images and files
  finish uploading before any chat message. Text parts send first, followed by
  downloadable native file messages in artifact order, including MP4 files
  without a media preview. All messages use the same resolved conversation;
  `message_ids` returns text and file IDs in send order. A read/upload failure
  sends no messages. Later send failures stop immediately and report already
  sent IDs; the reply tool settles text and artifact partial failures in the
  same structured failure shape. Send exceptions before any receipt retain
  their thrown behavior. Created messages are not retracted. Platform failures
  retain the operation, available HTTP status, Feishu code, reason and log ID without
  copying SDK request data. No image argument or path-root allowlist is added.
  (Task: [configure-feishu-card-mode](/.agents/tasks/channel/configure-feishu-card-mode/requirement.md).)
- **Inbound messages read as one text body.** Text, rich posts, cards, and
  attachments reach the model as one `<content>` body whose mentions are
  written exactly as the `reply` tool takes them, `<at user_id="...">Name</at>`,
  so what the model reads is what it writes back. Only a mention the platform's
  own mention records name is substituted; text that merely looks like one
  stays literal. A rich post is read from its native `content_v2` projection.
  A card contributes its visible text and its images and files, read from the
  event alone, plus a `<refs>` row naming the message as a rich card the model
  can pull in full with lark-cli; layout, controls, and link targets are not
  reconstructed. Images and files anywhere in a message are downloaded, cached,
  and budgeted the same way and rendered as `<attachment>` where they stood.
  Changing outgoing replies does not change the raw-event mention gate for
  peer-bot admission.
  (Task: [read-feishu-inbound-as-text](/.agents/tasks/channel/read-feishu-inbound-as-text/README.md).)
- **A question the agent cannot answer becomes a card, and the turn ends.**
  When an agent is blocked on a decision only the user can make, the built-in
  Feishu channel posts an interactive question card — 1-4 single-select
  questions, each with an "Other" text box — and the agent stops and waits: the
  tool returns as soon as the card is sent, never the answer. Only a person the
  chat's inbound access policy admits may answer (the operator's 2026-09-30
  ruling, "卡片点击应该走和入站消息一样的门禁"; before it, anyone in the chat
  could); anyone else gets an error toast and changes nothing. The
  answer arrives as an ordinary inbound message carrying who clicked and the
  answered card's message id. A supplied reply message id is used directly, including
  one the session has not observed; without one, the card is a new chat message.
  Answers and expiry notices follow the card's actual conversation, obtained
  from message details. A failed lookup does not redirect them to the parent
  chat. Follow-up questions addressed to the card stay in its existing topic.
  The agent can put the explanation that precedes the decision on the card,
  above the questions, instead of sending it as a separate message; it stays on
  the card once the card is answered, dismissed, or expired. Dismissing the card
  tells the agent to stop asking and talk it through instead; a card nobody
  answers stays answerable for 24 hours, then closes itself and tells the agent
  to stand still rather than wait forever. A restart drops open questions
  without telling the agent; a later click says the question is gone.
  (Domain: [channel](/.agents/domains/channel.md).)
- **A message that starts with a known slash command is executed, not
  delivered.** In the built-in Feishu channel a human message whose leading
  text is `/bind`, `/dissolve`, `/help`, `/stop`, or `/teams` is carried out by
  the Channel itself and answered as a receipt: no agent sees it, and no agent
  is asked to render the reply. Only the leading token selects the command —
  the same token mid-message is ordinary text — and in a group the bot must be
  @-mentioned. What follows the token is the command's argument; a command that
  takes none ignores it, so trailing words after `/stop` still change nothing.
  Nothing gates a command beyond the ordinary authorization to deliver a message
  here; there is no separate command permission. When there is no object to act
  on, the answer is one line saying why. `/stop` interrupts the agent this
  conversation talks to directly — the bound Team's TeamLeader, or the
  Dispatcher Agent in a DM — and never its
  TeamMates. It reaches whatever that agent is doing, including work it started
  for itself rather than in answer to a message here. An agent that is not
  running is reported idle rather than started in order to be interrupted. `/teams` posts a card of
  every running Team on the dispatcher — not only the ones this conversation
  can reach — grouped by repository, each with its TeamLeader runtime, its
  intent, and links to the chats and topics bound to it, a topic link opening
  that topic rather than its group; listing them all is an operator
  ruling by code size, not an oversight. `/dissolve` dissolves the Team bound
  to this conversation with a generated note and never forces; when it is
  accepted the conversation gets no receipt, because the Team's close already
  announces itself there. A refusal, and a conversation with no bound Team,
  still answer in words.
  (Task: [add-feishu-slash-commands](/.agents/tasks/channel/add-feishu-slash-commands/README.md).)
- **`/bind <team_name>` routes the whole group from inside the conversation.**
  An operator can point a Feishu group at a Team by typing, without asking an
  agent to call a tool. It always binds the whole chat, so typing it inside a
  topic routes the group rather than that topic. A chat already answered by
  another Team is rebound without ceremony, and the Team that lost it is named
  on the card. A direct message is refused, a missing or closed Team is refused,
  and a refused bind changes no routing. A successful bind has no receipt of its own: the binding
  card is the answer, and it is delivered into the conversation the command was
  typed in rather than into the chat it bound — so an operator who typed it in
  a topic hears back in that topic. Naming no Team answers with the command's
  usage.
  (Task: [add-bind-and-help-slash-commands](/.agents/tasks/channel/add-bind-and-help-slash-commands/README.md).)
- **A chat is either bound to one Team or run as a collaboration space, never
  both.** Routing a Space's own chat to a single Team would quietly take over
  its still-unbound topics and stop new topics from getting a Team of their own, with
  nothing said. Both ways of reaching that state are refused and change nothing:
  binding the chat of an existing Space — typed as `/bind`, or asked for by an
  agent through `bind_channel` — and registering a Space on a chat that is
  already bound, which says which Team holds it so the operator knows what to
  release first. Binding a single topic is untouched, which is what the Space
  itself does when it provisions one, so a Space with topics already running can
  still be reconfigured.
  (Task: [add-bind-and-help-slash-commands](/.agents/tasks/channel/add-bind-and-help-slash-commands/README.md).)
- **A rebind names the Team it displaced.** The card announcing a binding shows
  a `Previous Team` line whenever the conversation was answered by a different
  Team before. It appears on every path that binds, including the MCP tool, and
  is absent on a first bind and on rebinding a chat to the Team that already
  holds it, where nothing was displaced.
  (Task: [add-bind-and-help-slash-commands](/.agents/tasks/channel/add-bind-and-help-slash-commands/README.md).)
- **`/help` lists the commands.** It answers with every command the Channel
  knows, each with its usage and a one-line summary, in English. The list is
  the command table itself, so a command the Channel can run is a command
  `/help` names.
  (Task: [add-bind-and-help-slash-commands](/.agents/tasks/channel/add-bind-and-help-slash-commands/README.md).)
- **Whole-group `bind_channel` supports explicit `trust_group` and
  `require_mention` overrides, and TeamLeaders may take over whole-group
  bindings without inheriting the previous Team's overrides.** Both Dispatcher
  `bind_channel` and TeamLeader self-service `bind_channel` accept optional
  `trust_group` (`boolean`), `require_mention` (`boolean | null`), and
  `unmentioned_cooldown_ms` (`integer | null`, `0..2147483647`) on whole-group
  binds (refused on topic-only binds; access-loosening patches are refused
  under `access.json` `group.policy: "block"`). TeamLeader `bind_channel` still
  carries no `team_name` argument (binding only its own Team): whole-group
  binds may rebind a chat previously routed to another Team (refusing
  whole-group options when another Team owns an exact topic in that chat),
  while topic binds (`thread_id`) and `unbind_channel` remain restricted to
  routes that are unbound or owned by the calling Team (`requireOwner`,
  including preventing a topic bind from shadowing another Team's parent-group
  binding). Overrides live on the whole-group binding row in the channel's
  routing document rather than mutating operator-maintained `access.json`:
  binding alone never implies trust, whole-group overrides apply when the
  target resolves to the whole-group binding or to an exact topic owned by the
  **same Team** (never bleeding onto another Team's exact topic binding),
  rebinding to a different Team without passing those parameters resets them to
  defaults rather than inheriting the previous Team's settings, same-Team
  rebinds preserve them when omitted, and unbinding or dissolving the Team
  removes them. When effective `require_mention` is `false`, unmentioned
  ordinary human group messages are delivered OpenClaw-style with
  `UNMENTIONED_GROUP_CHANNEL_REMINDER` and aggregated/throttled per
  conversation (5s debounce, 15s max-wait, 60s default cooldown configurable
  globally via `unmentioned_cooldown_ms` or per group via
  `bind_channel.unmentioned_cooldown_ms`, hard cap of 20 messages / 24,000
  rendered chars; arriving `@-mentions` drain buffered context or wait for an
  in-flight flush so messages are neither lost nor raced), while unbound topics
  still drop unmentioned messages so casual topics never auto-provision Teams
  or flood the Dispatcher. Peer bots, `/introduce` (which fails closed on
  unrecognized `group.policy`), and group slash commands (with strict flag/arg
  validation on `/bind` and `/cot`) keep their existing `@-mention` and
  sender-authorization boundaries.
  (Tasks: [add-feishu-bind-access-and-cot-controls](/.agents/tasks/channel/add-feishu-bind-access-and-cot-controls/README.md),
  [add-feishu-bind-unmentioned-cooldown](/.agents/tasks/channel/add-feishu-bind-unmentioned-cooldown/README.md).)
- **`/cot [off|on|verbose]` selects COT progress card mode per bound Team or
  for the Dispatcher, with `Get` → `OnIt` reaction fallback when off.**
  In a bound conversation (`plan.kind === 'bound'`), `/cot` targets that bound
  Team (Team-scoped, persisted in `FeishuRoutingDocument.cot_preferences`, and
  cleaned up on Team dissolution); in a Dispatcher conversation (DM or unbound
  group, `plan.kind === 'dispatcher'`), `/cot` targets the Dispatcher
  (channel-scoped, persisted in `FeishuRoutingDocument.dispatcher_cot_mode`);
  unprovisioned Collaboration Space topics (`plan.kind === 'provision'`) refuse
  `/cot` cleanly. Final `reply` messages are never affected. When no explicit
  `/cot` preference is stored, a Team defaults to **`off`** if any binding owned
  by that Team has `trust_group === true` or effective `require_mention === false`
  (exact topic rows inherit only global `access.json`, never another Team's
  parent-group override), and **`verbose`** otherwise; the Dispatcher defaults
  to **`verbose`**. Explicit `/cot off`, `/cot on`, or `/cot verbose` overrides
  always take precedence over defaults (including on `trust_group: true` or
  `require_mention: false` groups). In **`on`** mode, COT cards render an
  allowlisted brief progress projection only (status, public tool labels with
  `Completed`/`Failed`, compaction/interrupt/token-usage summaries, and
  automated notice labels) — never emitting private reasoning (even when global
  `cot.reasoning` is enabled), raw tool arguments/results/summaries, raw
  assistant text, raw input content, or raw turn-end reasons. In **`verbose`**
  mode, COT cards render full tool details, assistant text, input echo, turn-end
  failure reasons, and native reasoning when global `cot.reasoning` is enabled.
  In **`off`** mode, COT cards are suppressed and explicit `@-mentioned` group
  messages and direct messages (`p2p`) show a fail-open, add-then-cancel
  `Get` → `OnIt` reaction receipt (cleared on reply — targeted `message_id`, or
  a reply omitting `message_id` including Collaboration Space topic replies for
  settled `OnIt` and uncertain `Get` receipts while leaving still-in-flight
  pre-admission `Get` untouched — proven non-turn submission, `/cot on`,
  `/cot verbose`, Team close, or session close; full contract in
  [`.agents/domains/channel.md`](/.agents/domains/channel.md), leaving
  standing reminders unchanged and adding no reactions to unmentioned batches or
  COT-enabled turns). `/cot` without arguments reports the current mode and its
  source.
  (Tasks: [add-feishu-bind-access-and-cot-controls](/.agents/tasks/channel/add-feishu-bind-access-and-cot-controls/README.md),
  [add-feishu-bind-unmentioned-cooldown](/.agents/tasks/channel/add-feishu-bind-unmentioned-cooldown/README.md),
  [simplify-feishu-cot-modes](/.agents/tasks/channel/simplify-feishu-cot-modes/README.md).)
- **An interrupted turn says so on its card.** When a turn is interrupted, the
  card gains the line `[Request interrupted by user]` where the agent's next
  words would have gone, and the card's status reads 任务中断 rather than
  任务已完成. Both runtimes report both halves; the operator ruled after testing
  that they must agree. The line belongs to an interrupt the runtime itself
  reports: a card still open when its Team is dissolved or the service stops
  reads 任务中断 without it. What a stopped turn delivers still differs — Claude
  Code delivers nothing, Codex delivers what it produced before the stop.
  (Tasks: [add-feishu-slash-commands](/.agents/tasks/channel/add-feishu-slash-commands/README.md);
  the Channel-rendered line and the teardown case,
  [standalone-compaction-activity](/.agents/tasks/architecture/standalone-compaction-activity/requirement.md).)
- **The Feishu channel writes its slash-command and introduce text in
  English.** Command receipts, the running-Teams card, and the `/introduce`
  acknowledgement are English by operator ruling. This says nothing about
  agent-authored replies, or about the pairing-approval card, which keeps its
  Simplified Chinese default copy.
  (Task: [add-feishu-slash-commands](/.agents/tasks/channel/add-feishu-slash-commands/README.md).)
- **A collaboration space is a Channel product flow.** The Channel provisions a
  Team via ordinary `team.create` for a chat or topic it manages; provisioning
  progress is volatile, and a crash may leave an accepted orphan Team rather
  than a persisted saga. A newly provisioned Feishu topic Team's leader
  identity is the configured space identity followed by the chat id and the
  message id that triggered the Team, with the instruction to pass that message
  id to `reply` when no other is visible; the `reply` guard in the next bullet
  is a second line, not a replacement. Existing Teams and the shared space
  policy are unchanged; identity stays a string. The space detail tool returns
  that configured identity text or `null` together with the full policy and
  topic bindings; compact bind/unbind/list results leave those details on the
  explicit read.
  (Task: [simplify-feishu-replies](/.agents/tasks/channel/simplify-feishu-replies/README.md).)
- **Feishu spaces support native topic groups and ordinary groups using topic
  message format.** Switching an ordinary group back to chat message format
  preserves its space registration and all saved topic Teams while pausing new
  provisioning. Switching back restores the per-topic Team flow without
  re-registration or restart. Every explicit topic binding remains effective,
  including manual bindings, rebindings, and bindings after space unregistration.
  An unbound thread in chat format uses its whole-chat binding, if any, or the
  Dispatcher; a registered space has no whole-chat binding. Messages without a
  thread keep their chat-level route and never create a per-topic Team.
  Failure to read current group format also prevents new provisioning while
  leaving saved topic and parent-group routes effective. `/bind` still binds
  the whole containing chat even when typed inside a thread; MCP binding tools
  still select a topic only when their explicit `thread_id` names one.
  (Task: [support-converted-feishu-topic-groups](/.agents/tasks/channel/support-converted-feishu-topic-groups/README.md).)
- **A message with no message id inside a Collaboration Space chat is guarded
  by the Channel, not by prompt instruction.** Every other Feishu chat keeps
  today's behavior — an address-less message opens a new top-level message.
  Only inside a chat that carries a Collaboration Space does the Channel step
  in, for every message an agent sends there: `reply`, `ask_user_question`, and
  an extension's card (which passes the caller its tool handler received). It
  lands under the calling Team's own bound topic when exactly one exists with a
  known root message, and is refused with an instruction to pass a `message_id`
  otherwise. The check is caller-agnostic — it asks only "does exactly one
  topic name this caller" — so a Dispatcher Agent call, or an extension's
  background call with no caller, neither of which owns a topic binding, is
  always refused rather than special-cased; that is the mechanism protecting
  the space from a stray new topic working as designed, not a gap. The
  Channel's own messages are not agents' and are never re-addressed: a
  binding, unbinding, dissolution, or space notice goes where its route says
  (the space's own notices are chat-level). Nothing else about a Feishu chat's
  send behavior changed.
  (Domain: [channel](/.agents/domains/channel.md).)
- **An extension decision stays with the expected bound Team.** After a
  card click is acknowledged, or from its own timer, an extension can submit
  input through that Feishu instance and observe the admission result. If the
  conversation no longer belongs to the expected Team, the call delivers
  nothing: it does not redirect to another Team or the Dispatcher, or create a
  Team. Closing the instance refuses new calls while already invoked calls
  return their actual result. Admission is not task completion or proof that a
  person saw a reply. The operation does not move the card's presentation
  anchor or open a receipt; existing Core input-event display still applies.
  Ordinary inbound and detached card forwarding retain their existing behavior.
  (Task: [add-extension-input-delivery](/.agents/tasks/channel/add-extension-input-delivery/README.md);
  contract: [Feishu extensions](/.agents/domains/channel.md#feishu-extensions).)
- **A provisioning run that produces no Team answers in place.** When a
  collaboration space cannot provision the Team a message was routed to, the
  Channel replies under that message — `Could not start a Team for this
conversation. The reason is in the Dreamux log.` — and delivers nothing to
  the Dispatcher Agent. The notice names no reason, because raw failure text
  can carry host paths into a group chat. A settled question-card answer on
  such a topic is dropped with a log line instead, since re-routing an answer
  already given risks a second turn for it.
  (Task: [add-dispatcher-submit-command](/.agents/tasks/architecture/add-dispatcher-submit-command/README.md).)
- **Binding changes are confirmed with a card, and the card names real paths.**
  When a chat, topic, or space binding changes, the built-in Feishu channel
  posts a confirmation card: space-bound shows the space name, TeamLeader
  runtime, and repo policy; route-bound shows the binding kind, Team name,
  TeamLeader name, configured runtime ID, and runtime cwd. Explicit Channel MCP
  unbind says that only the route was removed and the Team remains active; final
  Team dissolution says that Team closure removed all of that Team's routes; an
  early route removal on `TEAM_CLOSED` stays cause-neutral until closure is
  final. The route-bound, route-unbound, and Team-dissolved cards use English
  Card 2.0 copy; the cause-neutral route-ended card keeps its existing schema.
  The absolute repo cwd and runtime working directory are **deliberately**
  disclosed to the bound conversation's members — an explicit operator ruling
  that narrowed the earlier disclosure allowlist. Delivery is best-effort with
  one retry; a failed card never affects the binding change it reports. A card
  for a topic replies under the topic's root message. A topic bound by tool, or
  bound before roots were persisted, learns it from the first message accepted
  in it, or else asks Feishu for the topic's root when a card needs it; if that
  read fails, the card is skipped and logged — it never lands in the parent chat
  or opens a new topic. Successful
  `bind_channel` and actual `unbind_channel` MCP receipts also tell the agent that
  the system sends this card automatically on a best-effort basis and no additional
  user notification is needed. A no-op unbind or refusal makes no success or
  card-delivery claim.
  (Task: [strengthen-dispatch-and-compaction-text](/.agents/tasks/mcp/strengthen-dispatch-and-compaction-text/requirement.md).)

## Team lifecycle

- **TeamLeaders are guided to delegate useful independent work.** Their launch
  prompt encourages TeamMate collaboration when it can save time or improve
  quality. It explains why TeamMates are better suited to team collaboration:
  shared workspaces (or optional isolated worktrees or targeting another
  repository), context continuity, and different models for complementary
  perspectives. It expresses a capability-based preference over native subagents,
  not a prohibition on them. The TeamLeader's spawn description identifies
  the separate Dreamux runtime-session mechanism. Native collaboration mode and
  reasoning effort remain the user's choice; Dreamux does not enable Ultra or
  override native delegation restrictions. This guidance is TeamLeader-only.
  The prompt directs them to `teamwork` when needed collaboration guidance
  is missing from their current context. A new turn or handoff does not itself
  require rereading the skill. The skill guides cross-repository delegation via
  `repo` (`managed` with an absolute `path` for isolated edits/builds/commits;
  `reuse-cwd` with an absolute `path` for read-only work or inspecting an
  existing checkout) and explains that a member's standing identity survives
  close/reopen and cannot be changed through `send`.
  (Decision: [2026-10-10 follow-up](../tasks/builtin-skills/guide-proactive-teamwork/requirement.md).)
  (Clarification: [2026-10-14 TeamLeader follow-up](../tasks/mcp/enable-team-member-messaging/README.md#teamleader-delegation-clarification-2026-10-14).)
  (Superseding direction: [2026-10-15 collaboration follow-up](../tasks/mcp/enable-team-member-messaging/README.md#teamleader-collaboration-direction-2026-10-15).)
  (Cross-repo guidance: [2026-12-28 follow-up](../tasks/builtin-skills/guide-cross-repo-teammate-spawn/requirement.md).)

- **Workspace isolation defaults to off.** Omitted dispatcher workspace policy
  uses `enabled: false`; explicit true/false values retain their meaning.
  Configuration: [state and config](/.agents/domains/state-config-and-files.md).
- **The Team record is the only existence fact.** A readable, valid Team record
  means the Team exists and its name is taken; no record (or an invalid one)
  means no Team and a free name. Nothing else — ledgers, claims, identities —
  competes with it. Constructing and live Teams, pending record work and
  unfinished cleanup retain their authoritative value in memory. Fully
  retired history is read from disk on demand; editing, deleting or damaging
  that retired record is observable on the next query or name probe. History
  remains on disk, and records remain server-owned.
  (R74: [review repairs](/.agents/tasks/architecture/code-organization-refactor/artifacts/review-fixes-20261003.md).)
- **Dissolve means terminate now and reclaim.** The user pressing dissolve
  wants processes dead and tokens no longer burning: both MCP scopes answer
  `{status: "submitted"}` as soon as the Team owns the background
  work, before anything has stopped; all member runtimes then stop and close
  behind that receipt, and slow physical cleanup (large worktrees) continues
  after that. The Command receipt retains its acceptance and Team-name fields.
  `force` is the explicit authorization to discard local changes.
  A TeamLeader dissolving its own Team usually never receives the tool
  response; that connection loss is the expected surface, and delivery failure
  never rolls the dissolve back. Automatic cleanup removes only the worktree
  itself: it **never deletes the managed branch, its commits, a reused
  directory, or the source repository** — a user's committed work survives
  every dissolve. A managed worktree requested without `cleanup` is
  `delete-on-close` (operator ruling R31 in the refine-model-facing-surfaces
  record, 2026-09-06: kept worktrees piled up); pass `cleanup: keep` to retain
  one.
- **Dissolve becomes final when the Team record says `closed`.** A non-forced
  dissolve first checks the Team's own managed `delete-on-close` checkout
  and every member's, including cold members and checkouts retained after
  close. One `TEAM_DISSOLVE_BLOCKED` refusal identifies every dirty or unmerged
  target and its reason, leaving the Team open. If another dissolve was
  accepted during the check, the caller receives its receipt. `force`
  authorizes discarding local changes across all these checkouts.
  An accepted dissolve cancels any in-progress Team checkout creation before
  writing `closed`. If that write fails the Team remains open and the next
  input can create the checkout again. After the write, Dreamux stops
  Workflows, the scheduler, members and the leader in order. An ordinary
  member close can remove its clean checkout. Only after child shutdown does
  Dreamux apply the dissolve's `force` to remaining member checkouts and then
  the Team's own checkout. Each step is attempted and failures are logged.
  A checkout dirtied after the precheck is retained without `force` and the
  Team stays closed.
  (Task: [add-feishu-slash-commands](/.agents/tasks/channel/add-feishu-slash-commands/README.md);
  operator ruling R62/R67 in the code-organization-refactor rulings record,
  2026-09-28: worktree precheck, then write `closed`, then destroy every child
  service one after another, then worktree cleanup; a failure after `closed`
  never reopens the Team. Member checkouts in the precheck and cleanup:
  operator ruling "联合检查并清理全部残留" in
  [member-worktree-record-owned](/.agents/tasks/workspace/member-worktree-record-owned/README.md).)
- **Creation tools use entity-based worktree names.** The Dispatcher-facing
  `teammate.spawn` and `team.create` MCP tools, the TeamLeader-facing
  `teammate.spawn`, and Workflow `agent(prompt, { repo })` accept repo mode,
  path, base ref, branch, and cleanup controls, but no custom directory slug.
  Both Team and Dispatcher Workflows accept `isolation: "worktree"` as
  shorthand for `repo: { mode: "managed" }`, mutually exclusive with `repo`.
  With neither option a Team member borrows the Team directory (`reuse-cwd`,
  `keep`) and `teammate.spawn` omits `repo` from the receipt. A managed
  request returns `repo: { path, branch }` in the spawn receipt. For a Team
  member without `path`, the source is the Team's recorded repository or the
  repository containing its directory. A Team outside Git gets an explicit
  error. A new branch starts at `base_ref` (default `HEAD`) resolved in the
  Team directory, so `HEAD~1` follows the Team's history. Existing branches
  ignore `base_ref`. Explicit `path` and `reuse-cwd` work as for Dispatcher
  members. A managed worktree's directory follows the concrete
  TeamMate name or `team-<team_name>`; its default branch uses the same name
  under `dreamux/`. An explicit branch remains selectable. The TeamLeader's
  `teammate.close` description and the `teamwork` skill say that closing a
  member removes its clean managed `delete-on-close` checkout, so close only
  a member that is no longer needed. Existing workspaces and Command inputs
  keep their meaning.
  (Requirements: [remove-creation-repo-slug](/.agents/tasks/mcp/remove-creation-repo-slug/requirement.md),
  [member-worktree-record-owned](/.agents/tasks/workspace/member-worktree-record-owned/requirement.md).)
- **A managed worktree can start from an explicit linked checkout.** When
  `repo.path` names a linked checkout, the record stores the main repository
  root as `source_repo`, and Dreamux reads `.dreamux-worktree.json` from that
  root. For a new branch, Dreamux resolves `base_ref` (default `HEAD`) in the
  linked checkout. A TeamMate can reopen or recover its managed checkout from
  the recorded repository and branch after the source linked checkout is
  removed. (Task:
  [external Swarm plugin](/.agents/tasks/architecture/external-swarm-plugin/requirement.md).)
- **Managed worktrees run an optional repository-root setup script.** When
  Dreamux creates a new managed Git worktree (`team.create`, a Dispatcher or
  Team member's first start after a managed `teammate.spawn`, a managed
  Workflow `agent()`, or reopening a closed managed TeamMate whose checkout was
  deleted), it reads `<sourceRepo>/.dreamux-worktree.json` if present.
  An omitted or empty script and reused directories skip setup. The JSON config
  defines `setup.script`, optional `setup.background` (default `false`), and
  optional OS overrides (`darwin`, `linux`, `win32`). Malformed JSON, unknown
  keys or invalid types fail before `git worktree add`. The script runs via
  the OS default shell in the new worktree root under the Dreamux host user,
  outside the agent sandbox. Dreamux sets `DREAMUX_SOURCE_REPO` and
  `DREAMUX_WORKTREE_PATH`. With `background: false`, worktree creation waits
  for the direct shell to exit `0` before any agent launches or receives its
  first prompt. Daemonized children of a successful script may keep running.
  Member close, Team dissolve,
  `workflow_stop` and host shutdown stop the whole process tree of a running
  `git worktree add` or foreground script. A failure or cancellation rolls
  back the unfinished checkout even with `cleanup: keep`, once termination is
  confirmed. Branches and commits survive. Under `background: true`, a
  trigger failure (`spawn()` throwing) still fails loud and rolls back, while
  once started the agent launches immediately, nothing cancels the script, and
  runtime completion or failure is written to Dreamux logs. Over the MCP stdio shim, `mcp.toolcall` waits without the 10s
  handshake socket timer (aborting pending sockets when the MCP transport
  closes) so legitimate foreground setup scripts are not cut short at 10s.
  (Tasks: [add-worktree-setup-script](/.agents/tasks/workspace/add-worktree-setup-script/README.md),
  [member-worktree-record-owned](/.agents/tasks/workspace/member-worktree-record-owned/README.md);
  cancellation scope: operator ruling "其实不止 worktree 脚本，如果我从 Chromium 仓库创建 worktree，也会跑很久很久，我理解这里还是尽量做到不等那么久。")
- **An interrupted checkout can be recovered on next access.** Team status,
  list and history expose the recorded state in `worktree_cleanup`. A member's
  status exposes `repo.cleanup_state`. A new managed record starts at
  `deleted` (owns no checkout). An occupied path, dangling symlink or existing
  Git registration blocks creation with a named error and stays untouched.
  `preparing` covers checkout and setup until `managed-active`. A failed
  creation keeps a closed record. After an interruption Dreamux reclaims a
  checkout registered at the recorded path, even if Git had yet to set its
  branch. Recovery runs on member send, Team input, close of an open member
  or Team dissolve. Closing an already closed member only reads the record.
  A member reopening a removed checkout uses the current Dispatcher workspace.
  Startup cleanup covers the closed Team's own checkout. A crash after the
  closed write can leave member worktrees under that Team for manual inspection.
  (Task: [member-worktree-record-owned](/.agents/tasks/workspace/member-worktree-record-owned/README.md).)
- **`identity` shapes only the agent it is given to.** The `identity` passed
  to `team.create` guides the created TeamLeader alone; members do not inherit
  it — each member's identity comes from its own `teammate.spawn`.
- **Creating a Team starts no process.** `team.create` without a `prompt`
  creates the Team and its TeamLeader identity and starts nothing; the
  TeamLeader's runtime starts with the first message that reaches it, and a
  runtime that cannot start says so on that message's display rather than at
  creation. With a `prompt`, the runtime starts inside that first turn. A
  TeamMate's runtime has always started with its spawn prompt.
  (Ruling: [split-streaming-display-from-pushback](/.agents/tasks/architecture/split-streaming-display-from-pushback/requirement.md).)
- **MCP receipts and scans stay compact; status keeps the detail.** Team and
  TeamMate MCP tools project operation-specific results independently of the
  Command/domain values. Creation keeps allocated names and actionable workspace
  facts; submission keeps status/errors; close keeps lifecycle and cleanup
  outcomes. MCP lists accept status/limit/cursor and default to the first 20 non-closed
  rows (maximum 100), returning total and next_cursor. Exact status or all
  includes closed resources; paging reads current state rather than a frozen
  snapshot. History preserves recovery search,
  close-note previews, and pagination. Full `status` reads retain session IDs,
  workspace, intent, lifecycle/error details, and full close notes. A TeamMate's
  `created_at` and `updated_at` are identity timestamps, not recent Activity;
  `last` remains its recent-activity read. The Team `status` field means only
  `starting`, `running`, or `closed`, not native runtime liveness. Commands keep
  their full values, including the shared flat Team create/status summary.
  (Original Command projection decision:
  [unify Team command projections](/.agents/tasks/architecture/unify-team-command-projections/README.md);
  MCP change: [simplify MCP results](/.agents/tasks/mcp/simplify-mcp-results/README.md).)
- **A TeamLeader can inspect its own Team for recovery and message its owning
  Dispatcher upward.** Its zero-parameter `team.status` returns the same full
  summary as Dispatcher Team status, including `leader_session_id`, intent, and
  runtime cwd. Its `team.report({ prompt })` sends a peer message
  to this Team's owning Dispatcher with Core-bound `from`/`team` provenance and
  peer authority (`AGENT_PEER_REMINDER`), returning an admission receipt with
  no automatic reply loop — intended for cross-team dependencies, external
  coordination, or user decisions unreachable in the Team's own conversation.
  Both tools are bound to this Team and grant no global Team list/history or
  selection. Member rows remain on `teammate.list`; status adds no
  message-history storage.
  (Requirements: [simplify MCP results](/.agents/tasks/mcp/simplify-mcp-results/README.md),
  [Dispatcher secretary and bootstrap](/.agents/tasks/architecture/dispatcher-secretary-and-bootstrap/README.md).)
- **The Dispatcher can cold-read one TeamLeader's recent activity on demand.**
  `team.last` on the Dispatcher's `team` MCP server reads assistant messages
  (and optional tool records with `include_tools: true`) for one named Team's
  leader without starting or resuming it or materializing a dormant/closed
  Team. `team.last` returns `team_status`, `leader_name`, activity records,
  pagination, and `transcript_path` (leaving leader runtime status and errors
  on `team.status`); `teammate.last` MCP output returns activity records,
  pagination, and `transcript_path`, leaving status fields on `teammate.status`.
  (Task: [Dispatcher secretary and bootstrap](/.agents/tasks/architecture/dispatcher-secretary-and-bootstrap/README.md).)
- **A Codex leader's session title updates its Team intent.** When the native
  title notification arrives, Core queues it as the Team's topic; after that
  write commits, `/teams` displays it. A failed title write retains the previous
  topic and is logged without stopping the leader. The creation topic remains
  until a usable title commits. Ordinary member titles do not overwrite the Team
  topic, and this requires no additional summary work from the leader. Claude is not
  included. This does not add automatic naming to Dreamux's private app-server;
  a name must be written through that instance before an update arrives.
  Previously sent Team-list cards remain snapshots.
  (Task: [Sync Codex session titles to Team intent](/.agents/tasks/architecture/sync-codex-session-title-to-team-intent/README.md).)
- **Closed entities are records.** A closed Team or TeamMate is never
  materialized into a live object by startup, queries, or cleanup; the one door
  back is an explicit `send` that reopens a member.

## Antigravity runtime provider

An agent can select the external
`npm:@excitedjs/agent-runtime-antigravity` provider. Its config chooses the
native agy TUI through private tmux (the default) or one resident ACP v1
session; an omitted transport means `tmux`, and failures never switch modes.
The operator authenticates agy outside Dreamux, just as they install and
maintain other native CLIs: Dreamux provides no Antigravity login, OAuth,
account pool, or rotation. Existing conversations resume by their exact native
conversation id, and recent activity remains readable after the runtime stops.
Both modes use agy's default agent and additive provider-cache customizations,
not a Dreamux custom-agent or a user skill-directory write. Skills-only
launches (including ACP) share one `<cacheDir>/antigravity/skills/<key>` view
per skill-root set through the same shared cache primitive as Claude Code in
copy mode (dereferenced copies with content-fingerprinted refresh so `agy`
workspace-root containment accepts the skills), while launches requiring
per-runtime MCP config or role rules materialize a per-runtime `.agents` view
with copied skills. (Task:
[share Antigravity skills cache](/.agents/tasks/architecture/share-antigravity-skill-cache/README.md).) A fresh tmux session
may be ready before agy allocates its conversation; the first real submission
publishes that native id before confirming admission. Native `disabledTools` is
not blocked.
In tmux mode, busy non-user news uses agy's native input queue through the same
admission path instead of being rejected by Dreamux; there is no provider-side
news queue or synthetic `appended` result. (Task:
[integrate Antigravity runtime](/.agents/tasks/architecture/integrate-antigravity-runtime/README.md).)

Session-bound neutral `outputSchema` (such as Dynamic Workflow steps declaring
`schema`) is supported without extra transport configuration for root schemas
declaring `"type": "object"`: when `outputSchema` is present, the provider runs
a resident `agy --input-format stream-json --output-format stream-json
--json-schema` session with additive provider-cache `.agents` customizations via
`--add-dir`, publishes the native conversation id before settling, and fails
loudly on non-object root schemas or `SUCCESS` turns missing
`structured_output`. Ordinary sessions without `outputSchema` remain on the
configured `tmux` or `acp` transport. (Task:
[support Antigravity structured output](/.agents/tasks/architecture/support-antigravity-structured-output/README.md).)

In ACP mode, live conversation display aligns Antigravity tool rows and streams
with Claude Code and Codex: `read_file`, `write_file`, and `edit_file` show the
file basename on the collapsed row while placing the raw path in `items` for
Core redaction; `run_command` prefers `toolSummary` over the command's first
line, extracts plain text from ACP `content` or `rawOutput.output` instead of
raw JSON, and marks non-zero `exit_code` as failed without altering native turn
settlement; MCP tools use `action: null` and `<toolName> · <toolSummary>` when
`toolSummary` is present; streamed `agent_thought_chunk` and
`agent_message_chunk` emit live `assistant.reasoning` and `assistant.message`
using native `messageId` when supplied or monotonic process-local live display
block ids when omitted; `token.usage` remains omitted because agy reports
per-turn rather than cumulative counters. (Task:
[align Antigravity COT display](/.agents/tasks/channel/align-antigravity-cot-display/README.md).)

## Pi runtime provider

An agent can select the external `npm:@excitedjs/agent-runtime-pi` provider,
which drives the operator's installed Pi coding agent CLI
(`@earendil-works/pi-coding-agent >= 1.1.0`) in resident `pi --mode rpc` mode.
Authentication, model catalogs, and CLI updates stay in Pi's operator state
root (`~/.pi/agent` or `PI_CODING_AGENT_DIR`). Core-supplied skills
(`--skill`), append-only role instructions (`--append-system-prompt`), and MCP
servers (registered with `exposure: "direct"` under the `dreamux-` namespace
via child environment so lease tokens never touch disk and Core servers do not
collide with user `mcp.json`) apply additively without mutating the workspace
or `~/.pi/agent/`. `extra_args` passes through verbatim (ephemeral startups
with no persisted session file fail loudly). Existing sessions resume by exact
persisted session file path, live activity streams reasoning, tool calls,
compactions, session titles, and cumulative `token.usage` (seeded on startup
from `get_session_stats` plus live `message_end` and `compaction_end` usage),
cold activity reads walk Pi's active v3 tree branch after stop, and neutral
`outputSchema` uses Pi's terminating-tool extension pattern
(`dreamux_structured_output` with `constrainedSampling` + `terminate: true`,
failing the turn loudly if the model ends without calling it). (Task:
[integrate Pi runtime](/.agents/tasks/architecture/integrate-pi-runtime/README.md).)

## unAgent runtime provider

An agent can select the built-in `builtin:unagent` provider: the `unagent`
plugin is always loaded as `createUnagentPlugin` from
`@excitedjs/agent-runtime-unagent`, and the bare
`npm:@excitedjs/agent-runtime-unagent` ref also resolves to its package-root
default factory. It drives a dedicated headless `unagent-daemon` subprocess over
a volatile JSON-RPC 2.0 Unix socket (or Windows named pipe). Model settings and
session storage stay under unAgent's operator state root (`$UNAGENT_HOME` or
`~/.unAgent`, with optional `data_dir`, `settings`, and `profile` overrides).
Core-supplied `systemPrompt`, `mcpServers` (namespaced `dreamux-<name>` in an
isolated per-session `McpHub`), and `skillSources` (`skillDirs` exposed as
`host:<slug>` skills in unAgent's `# Skills` prompt section and `skill` tool)
pass ephemerally on `session.create` and `session.resume` without mutating
`settings.toml`, copying skills, or persisting credentials into `events.jsonl`
(requiring `@unagent/cli@0.1.6+` /
[unagent-dev/unagent#3](https://github.com/unagent-dev/unagent/pull/3); older
daemons fail loudly). Private reasoning is never forwarded as progress or final
response text; only COMPLETED `model/message` assistant messages become
`assistant.message` activities with per-instance `unagent-<instance>-msg-*` ids
(and fallback `unagent-<instance>-compact-*` ids for compactions without a
native `turnId`), while
cumulative `session.delta` chunks are intentionally ignored to avoid card
flooding.
Turns settle strictly on `turn/completed`; a `user`/unlabeled trigger is sent
with `delivery: "steer"` when the daemon advertises `turn.steer`, and
`turn/steered` input ids share the active turn's settlement (older daemons
fall back to follow-up submit). Per-agent launch overrides `provider`/`model`
(string choice name, or `{ provider, model }` for cross-provider selection when
`provider` is set) and `effort` (`reasoningEffort`) plus `approval_mode`
(default `"allow-all"`,
also `"read-only"` and `"ask"`) are forwarded under `session.hostControls`
without mutating `settings.toml`: `allow-all` mirrors the unattended yolo posture of Claude Code and
Codex, replaces the unAgent `settings.toml` approval baseline (including
`denyTools`), and disables the OS sandbox; in tighter modes the adapter
auto-answers only the unAgent >= 0.2.0 coordination tools under
`auto_approve_agent_tools` (default true; set false to deny them) and, when
`auto_approve_injected_mcp` is true (default false), only
`dreamux-<name>.*` MCP tools, denying everything else. `allowed_read_roots`
adds operator read directories, and the host cache directory from
`context.paths.cacheDir()` — holding every dispatcher's
`feishu-attachments/` — is granted read access automatically. Background-task
peer turns without a Dreamux submission still publish `turn.result`;
unattended `user-input/requested` prompts are cancelled; neutral
`outputSchema` is supported on daemons advertising `turn.outputSchema`
(unAgent daemon >= 0.2.2): the AJV-validated value is read from
`turn/completed.outcome.output` and serialized as the result text, while
older daemons fail loudly; and cold `readRecentActivity` replays
`<dataDir>/sessions/<sessionId>/events.jsonl` without reasoning text.

## Codex reasoning effort

A submission containing `ultrathink` as a whole word, matched
case-insensitively, requests the current Codex model's highest supported
effort. All submission sources use the same rule. The submission itself reaches
the model byte for byte as it was assembled; beside it the turn carries one
added item, the sentence Claude Code injects for the same keyword, so both
runtimes tell the model the same thing. History, files, and tool results are
not independently scanned.

The next ordinary submission explicitly restores ordinary effort. Busy input
still submits without waiting and follows native merging and setting timing.
There is no guarantee of immediate escalation or continued elevation of a
merged native turn after ordinary input. Cold resume uses effective Codex
configuration or the model default for ordinary effort. Global configuration
and other threads are unaffected.

Decision: [Issue #430](https://github.com/excitedjs/dreamux/issues/430), whose
substring matching and silent submission were later aligned with Claude Code
by [promote model and effort](/.agents/tasks/architecture/promote-runtime-model-and-effort/README.md).
Implementation: [provider runtime](../domains/provider-runtime.md#codex-reasoning-effort).

## Ordinary member communication

- **Members can address their actual owner and peers.** Ordinary members of a
  Team and a Dispatcher's root collection receive `teammate.send` and `list`.
  `list` gives the concrete owner address and a filtered, bounded peer page.
  Self is excluded before counting/paging; closed peers remain selectable using
  status:closed or status:all.
  Its compact owner row contains `name` and `status`; peer rows contain name,
  status, configured runtime, and intent, excluding the caller itself. `send`
  returns admission status and any error, with a reminder on successful
  submission that a reply requires the recipient's explicit send.
  Member guidance names the actual owner, then states the delivery fact — the
  turn's outcome is reported, and a completed turn's final message is what that
  report delivers — before describing the send/list capabilities. `send` states
  its own condition: it carries what the recipient needs before the member's
  turn ends, rather than progress the turn result already delivers.
  Sender identity is host-bound; the model cannot forge it or address peers in
  another collection. Explicit messages reach only the target. Replies require
  an explicit send; a send receipt confirms admission. Sending to a closed peer
  reopens its recorded identity/session, without bypassing teardown or Workflow
  locks. Active Workflow members retain script-controlled values and do not
  receive these tools or the ordinary native-result subscription.
- **Member results go to the actual owner.** Each provider-observed normally
  completed or failed native result of an ordinary member reports to its
  TeamLeader or Dispatcher agent, including autonomous/background turns.
  Peer-triggered results have the same owner; peer messages themselves are not
  copied. Folded inputs produce one result report; distinct results each report
  even when their text is equal. A turn result does not prove the goal is done.
  Existing bound interruption results remain; unbound interruptions are not
  newly reported, and connection failure does not fabricate a native terminal.
- **Managed Teams do not stream into the Dispatcher conversation.** TeamLeader
  autonomous turns and internal member activity produce no unsolicited
  Dispatcher input. Explicit Dispatcher `team.create` with a prompt and
  `team.send` requests still receive their corresponding folded answer. Later
  leader continuations do not extend that request's reply obligation. Inventory,
  lifecycle state and Channel display remain separately observable.
- **Explicit messages wake; automatic reports require a live owner.** Automatic
  results do not start an unavailable owner runtime and may be rejected or
  dropped. This adds no durable mailbox or guaranteed offline replay. A member
  message addressed to its owner creates no automatic reply or new upstream
  obligation; a turn may still answer an already pending explicit request.

Requirement: [enhanced member communication](/.agents/tasks/mcp/enable-team-member-messaging/requirement.md).

## Background work and completion delivery

- **Background work survives the requested turn.** A Claude teammate may keep
  native background tasks running and process their completion in a later native
  turn. Ordinary-member observed normal/failed results now report to the actual
  owner even without a Dreamux submission, as described above. This does not
  create a request answer, a recursive parent push or process teardown.
- **Steering into background work still receives an answer.** A submitted
  request that joins an ongoing background follow-up is answered by that turn's
  result. A request that remains queued waits for its own result. Folded requests
  share one completion delivered once per recipient; the turn's original trigger
  does not override those relationships.
  (Requirement: [background-turn repair](/.agents/tasks/completion-routing/adopt-completion-token-routing/requirement.md#background-turn-repair-2026-09-07).)
- **Only a person interrupts work in progress.** A completion report is news, so
  a busy Codex recipient reads it at its next step instead of having the response
  it was writing cancelled; an idle recipient still starts a turn, which is what
  resumes the work. A person's message is the one input that cuts in. A runtime
  that cannot tell the difference delivers everything as before, so this changes
  behaviour only where the runtime can act on it.
- **An owner is not told about the stop it asked for.** Closing a TeamMate,
  stopping a Workflow, dissolving a Team, and stopping or restarting the
  service end work that owner already decided to end; none of them push a
  stopped completion into it, and a service that is stopping delivers nothing
  that settles behind its fence. A turn that fails or is stopped on its own is
  still reported once.
  (Requirement: [lifecycle-stop pushback](/.agents/tasks/completion-routing/suppress-owner-close-stop-pushback/requirement.md).)
- **A finished Workflow reports facts, not its result.** When a run completes
  or fails, the agent that started it receives one tagged
  `<workflow-notification>`: the run id, the terminal status with the run's
  duration, agent counts (completed, failed, stopped) that add up to the run's
  total and the run error when there is one (its first line, at most 300
  characters, the full text left in `record.json`), a summary naming the script's
  `meta.description` (the run id when the record has none), the run's
  `record.json` as the output file whose `result` field holds the result, and
  the run's `journal.jsonl` — its phase/log timeline plus one result line per
  settled agent — with the hint to read it before diagnosing an unexpected
  result. The result itself is never inlined into, or spilled
  beside, the recipient's context; a TeamMate completion still carries its turn
  result. The COT card label `WORKFLOW FINISHED` is unchanged.
  (Requirement: [improve Workflow model visibility](/.agents/tasks/workflow/improve-workflow-model-visibility/requirement.md).)

## Observing agents

- **`last` is the mid-turn progress window.** Its story: a TeamMate has been
  running for forty minutes without returning; the operator asks the
  TeamLeader, who pulls the member's recent activity — while the turn is still
  open. MCP `last` defaults `include_tools` to false and returns assistant
  messages; `include_tools:true` also returns tool names/statuses, never tool
  arguments or outputs. Keep that choice while paging. This MCP default does
  not change Command/provider defaults or the live COT stream. It also returns the provider-confirmed canonical
  transcript_path, or null when unavailable. Codex may return a compressed tail
  rollout path even when records came from ancestor segments; failed reads do
  not guess a path. Optional turn_id names only an evidenced native turn, not
  a Core submission. Codex supplies it when native context is in the scanned
  segment; Claude omits it because user UUIDs and aggregated duration checkpoints
  cannot identify native turns. Unknown IDs remain absent.
  Claude reads preserve that active tail when attachments or queue/control
  records follow the newest conversation message; those native records are
  not themselves exposed as Activity.
- **`workflow_status` discloses a run one layer at a time.** Its story: the
  user asks how a Workflow run is going; the model reads the run layer by
  layer, each layer either glanceable or naming the parameter the next one
  takes. `workflow_list` rows give each run's `run_id` and the script's
  `description`. `workflow_status({run_id})` gives the run header (description,
  current phase, latest log line, error, times, the `journal.jsonl` path, and
  `output_file` — the `record.json` holding the result — once the run is
  terminal), per-phase agent counts (queued, running, completed, failed,
  stopped) that add up to the agent total, and every failed agent with its
  error. `workflow_status({run_id, phase})` returns only the run id, its
  status, the selected phase, and that phase's agents with status, when each
  began running (not when it was queued) and settled, and its error; an
  explicit `phase: null` selects agents
  started outside any phase, and an unknown phase lists none. The owner `last`
  tool on an agent's name shows that agent's execution process, while it runs
  and after the run closed it, but not its final result. No layer carries a
  result payload; the run's result is read from `output_file`. Looking is
  still for when the user asks: the `workflow_run` receipt names the run's
  `description` and keeps its don't-poll reminder unchanged.
  (Requirement: [improve Workflow model visibility](/.agents/tasks/workflow/improve-workflow-model-visibility/requirement.md).)
- **Live conversation display is a best-effort stream.** Runtime activity flows
  through neutral projection to the Channel as it happens; delivery is
  best-effort with no replay, no retransmission, and no delivery guarantee —
  display loss is acceptable, turn failure is not. The current Feishu COT card
  presentation is a deliberately tuned surface; changes to it are their own
  requirement, never a refactor side effect.
  (Decision: [feishu-cot-conversation-display](/.agents/tasks/channel/feishu-cot-conversation-cards/accepted-decision.md).)
- **Reasoning is opt-in and incremental.** The Feishu channel's optional
  `cot.reasoning` boolean defaults to false. When enabled, native reasoning
  blocks append provider increments with a `Thinking...` prefix per visible
  block; ordinary assistant text remains completed-block output. Only these
  reasoning fragments bypass Core redaction (operator, 2026-10-22: "chunk
  先不脱敏了，麻烦"). Feishu uses native reasoning events even when a client's
  visual style matches ordinary text. Adjacent increments are coalesced; COT
  append requests start at least 500ms apart per presentation, including the
  final batch. A replacement card starts from new increments without replay.
  (Task: [stream COT reasoning](/.agents/tasks/channel/stream-cot-reasoning/README.md).)
- **A native turn closes with a compact usage line when metrics are available.**
  Supported runtimes emit a dedicated `token.usage` activity immediately
  before the native end, carrying the native runtime's cumulative session
  counters; the Feishu CoT layer renders them as
  `ctx <value> | total=<count> in=<count> out=<count>`,
  optionally appending `| <rate> tok/s` and `| cache <percent>%` when the
  runtime supplies paired cumulative generation-speed (`speed`) or prompt-cache
  (`cache`) counters (unAgent supplies both `cache` and decode-window `speed`;
  Pi supplies `cache` and `AssistantMessage.durationMs` `speed`; Codex and
  Claude Code supply native `cache` and omit `speed`; Antigravity omits
  `token.usage`).
  Codex shows context percentage when the app-server supplies a positive
  window; without one the field is absent and the line shows `n/a`. Claude
  Code structurally lacks a window, so it shows its latest main-model input
  token count (excluding the final response) as a compact number. Counts use
  decimal lowercase `k`, `m`, and `b`, at most one decimal, and plain numbers
  below 1,000; `tok/s` rounds to at most one decimal (dropping trailing `.0`),
  and cache hit rate rounds to a whole percentage. Totals are native cumulative
  measurements, not a Dreamux historical ledger; Claude's cumulative scope is
  its resident query/process. Missing totals omit the activity, and missing or
  zero-denominator speed/cache metrics omit only their own segment. The counters
  are not conversation content: the line is display-only, never an answer
  delivered to another agent or inserted into model context, and the activity is
  live-only with no cold-read replay.
  (Tasks: [standalone-token-usage-activity](/.agents/tasks/architecture/standalone-token-usage-activity/README.md), [display-unagent-speed-and-cache-hit-rate](/.agents/tasks/channel/display-unagent-speed-and-cache-hit-rate/README.md), [simplify-feishu-cot-usage-summary](/.agents/tasks/channel/simplify-feishu-cot-usage-summary/README.md).)
- **A runtime's own conversation traffic is not the agent speaking.** What a
  Claude Code session emits as a `user` envelope — its tool results, and the
  context the CLI injects into its own conversation such as the whole SKILL.md
  after a `Skill` call — is never displayed as text. Only the tool result
  reaches the card, on the tool's own row. What the operator sent is a
  different fact: Core announces it as an input, and the Feishu card hides just
  the body the operator can already see in the chat.
  (Ruling: 「所有的 user 消息都隐藏即可」, 2026-09-03, in
  [split-streaming-display-from-pushback](/.agents/tasks/architecture/split-streaming-display-from-pushback/requirement.md).)
- **A subagent is not the agent speaking either.** When a Claude Code agent
  delegates to a native subagent, the card shows the agent's own `Agent` call
  and what it returned, and nothing the subagent said or did inside it — not
  its words, its tool calls, or their results.
  (Ruling: 「预期只需要渲染 main agent 的Activity。在 Provider 这层，Subagent 的 Activity 完全不需要上报。」,
  2026-09-16, in
  [hide-claude-subagent-activity](/.agents/tasks/channel/hide-claude-subagent-activity/requirement.md).)
- **Tool details use the runtime's facts.** Tool rows retain the fixed
  Read/List/Search/Edit action words before a summary, with the matching action
  name when no summary exists. The run action uses its summary directly or Bash
  when untitled. Tools without an action use the summary directly or the tool name
  when untitled, without the former 80-byte name cap. Rows keep the icon for their action.
  A call with items expands to its list of pills
  alone, including when it failed. Other calls show arguments as a code
  segment without an ARGUMENTS heading. Nonempty invocation always wins: the
  existing run action uses bash code, other actions use text code. Only when
  invocation is empty do the call's arguments
  supply formatted JSON or text code. Argument/invocation values are redacted
  like every other displayed member — secret masking and path rewriting both
  apply ("全量脱敏，跟其它成员一视同仁", 2026-09-11, superseding the
  2026-09-09 exemption); generic/MCP tools follow the same rule. Every non-list result has a separate
  sixth-level RESULT heading and horizontal divider after any arguments. Actual
  output follows the divider directly, without an extra status line for either
  outcome. When
  output is absent, this area shows Complete or Failed from the call's status,
  including when arguments are also absent.
  A JSON object or array is pretty-printed in
  a json code segment; other output is text with its existing indentation and
  column alignment preserved using no-break spaces. Text keeps its first ten
  content lines and adds the English truncation marker when more exist; a
  terminal newline is not another line. All segments share Feishu's per-event
  byte limit, applied in the Channel. Other display fields retain their existing
  Core redaction rules. Card-owned labels
  remain English. Tool details still arrive through the existing native
  START/END/RESULT event sequence.
  (Task: [COT tool details and notifications](/.agents/tasks/channel/refine-cot-tool-details-and-notifications/README.md).)
- **Automated input is summarized on the COT card.** A TeamMate completion is
  `TEAMMATE CALLBACK` followed by its producer's name, a due cron fire is
  `CRON TRIGGERED`, a Workflow callback is `WORKFLOW FINISHED` without a name,
  and the current Dispatcher restart input is `SYSTEM RESTARTED`. These are
  human display labels; the receiving agent still gets the full original body.
  A member's explicit `send` to its TeamLeader instead shows
  `TEAMMATE MESSAGE FROM <sender>` using its authenticated identity; the leader
  still receives the full body. Completion callbacks and other send directions
  retain their existing display. Other task submissions and ordinary input
  remain visible, and the Channel
  still suppresses its own already-visible inbound body by source ID.
  (Task: [COT tool details and notifications](/.agents/tasks/channel/refine-cot-tool-details-and-notifications/README.md).)
- **A compaction is one line.** When the runtime compacts its context, the
  card shows the line `COMPACTED SESSION`, and nothing of the summary the
  runtime wrote for itself. The uppercase label is specified in
  [strengthen-dispatch-and-compaction-text](/.agents/tasks/mcp/strengthen-dispatch-and-compaction-text/requirement.md).
  (Ruling: 「优化一下 COT 的展示效果 … 你需要同时兼顾 claude code 和 codex 这两边
  … 然后在 dreamux 的 activity 的 interface 里，扩展一些字段，最后
  feishu-cot-adapter 这里对齐最终上传到飞书的消息格式」, 2026-09-03, in
  [feishu-cot-conversation-cards](/.agents/tasks/channel/feishu-cot-conversation-cards/requirement.md).)
- **A displayed input is announced when it is submitted, and always ends.** The
  input appears before any runtime accepts it, using its body or the automated
  input label described above, so a submission that fails remains visible.
  Anything no runtime accepted — a stopped, skipped, ambiguous, or failed
  admission — ends its own display as a failure, carrying the reason, instead of
  leaving a surface open forever. That includes a completion push-back whose
  recipient's runtime disappears between the moment it is prepared and the
  moment it is submitted; a push-back to a recipient already known to be stopped
  is refused before anything is published and stays as silent as it was. On a Feishu COT card that is the platform's
  own 任务失败 terminal. A dropped push-back used to be silent.
  (Requirement: operator rulings 4, 8 and 9 in
  [split-streaming-display-from-pushback](/.agents/tasks/architecture/split-streaming-display-from-pushback/README.md).)
- **A card's terminal is the runtime's own.** A card ends when the runtime
  reports that its native turn ended, with the status and reason the runtime
  itself gave. What Dreamux then makes of that turn — a structured result it
  cannot decode, a submission it cannot attribute — fails that submission and
  does not recolour the card. A runtime torn down deliberately (`stop()` or
  lease revocation) while it was running reports that end itself as 已中断; an
  unexpected process crash or transport drop reports it as
  任务失败 with the failure reason; a failed startup emits no native end so
  Core closes the card as 任务失败 with the real startup error. On Feishu COT
  cards, failure terminals deliver strictly monotonic event timestamps followed
  by `RUN_ERROR` and `completeCot({ reason: 'error' })`, so the error message
  appears in chronological order after usage and the card cleanly terminates as
  任务失败.
  (Requirement: 「CoT需要真实反映agent provider现在正在发生的事情」 and the
  2026-09-03 ruling on display state in
  [split-streaming-display-from-pushback](/.agents/tasks/architecture/split-streaming-display-from-pushback/requirement.md);
  error-termination and provider parity in
  [fix-feishu-cot-error-termination](/.agents/tasks/channel/fix-feishu-cot-error-termination/README.md).)
  An inbound message moves the recipient's COT anchor and opens its receipt card
  when Core publishes `teammate.input` for that message, so refused, closed, or
  duplicate submissions never open a ghost card or disturb an open card. When a
  newer admitted inbound anchor supersedes an open card, that old presentation
  closes successfully and activity continues on the new anchor; route release,
  Team or session close, and runtime interruption remain interrupted.
  (Decision: 2026-12-31 single-timeline COT ruling in
  [refactor plugin platform and Swarm](/.agents/tasks/architecture/refactor-plugin-platform-and-swarm/requirement.md).)

## Failures the model sees

- **A tool's success text states its actionable facts and reminder together.**
  The tool writes actual names, workspace facts, workflow run ids or binding
  changes into its text. Nonempty text is forwarded verbatim in MCP `content`,
  without `structuredContent` or a serialized JSON copy. Tools that can carry
  text publish no output schema. Absent or empty text emits the structured
  business value as `structuredContent` alongside its compact serialized JSON
  in `content`, so clients whose model reads `content` (including Antigravity)
  as well as clients that read `structuredContent` (Codex, Claude Code) both
  receive the result. Dispatch and Feishu notification
  reminders remain visible in the same result as the facts the model needs.
  (Requirement: [simplify MCP results](/.agents/tasks/mcp/simplify-mcp-results/README.md),
  [emit structured content text](/.agents/tasks/mcp/emit-structured-content-text/README.md).)
- **Every tool failure is model-visible and actionable.** A domain-authored
  failure renders its stable code, reason, and next step; any other thrown
  error keeps its own code (or `INTERNAL`) and carries its native message
  verbatim — the errno, path, or provider text is the only concrete fact at the
  scene. There is no sanitized black-hole error and no "see server logs"
  response. Stacks go to logs; messages go up.
  (Owner: [model-facing-writing](/.agents/domains/model-facing-writing.md).)
- **Business rejections are results, not exceptions.** "This chat cannot be
  bound" reaches the model as an explicit error result it can act on, not as an
  internal fault.

## Scheduled work

- **Cron inventory is compact, with full prompts available before editing.**
  `cron_list` returns job ids, optional titles, schedules, time zones, enabled
  and recurring flags, next-run and last-fired times, the first 200 Unicode
  code points of each prompt as `prompt_preview`, and the complete prompt's
  UTF-8 byte count as `prompt_bytes`. `include_prompt:true` adds the complete
  top-level `prompt`; omitted or false leaves it out. Optional `id` returns
  only an exact match in the `jobs` array, or an empty array for an unknown id;
  omitted `id` lists all jobs. Neither mode exposes the stored action object
  or creation/update timestamps. The `scheduler.cron.list` Command retains
  complete job records, and persisted cron state is unchanged.
  (Domain: [scheduled-work](/.agents/domains/scheduled-work.md#mcp-surface).)
- **Cron fires submit immediately.** At the tick, the prompt is submitted to
  the agent; the provider may fold it into an ongoing turn. There is no
  held-fire waiting, no idle gating, and the only job action is prompting the
  owning agent. (Domain: [scheduled-work](/.agents/domains/scheduled-work.md).)
- **Cron edits preserve current intent.** Concurrent sparse updates retain each
  other's omitted fields. Settlement of an already submitted occurrence records
  that fire while preserving a later pause or replacement schedule.
  (Requirement: [selected PR #453 decisions](/.agents/tasks/architecture/apply-pr453-review-decisions/requirement.md).)

## Long operations

- **Operational reads share their owner's close fence.** Dispatcher close
  refuses Team inventory, status and history, TeamMate reads, and the
  Dispatcher's Workflow and cron reads. A dissolving Team refuses its member,
  Workflow and cron reads through the Team fence. Process-level Dispatcher
  inventory and status still report lifecycle state; closed Team history is
  readable while its Dispatcher admits reads.
  (R12/R13: [code-organization-refactor rulings](/.agents/tasks/architecture/code-organization-refactor/rulings.md).)
- **An accepted Workflow still needs admission for each new TeamMate.** Once
  its Team or Dispatcher starts closing, another construction is refused
  before name allocation, workspace resolution, identity creation, or launch
  hooks. A Team refusal takes precedence over a Dispatcher refusal.
  Construction admitted before close keeps its existing stop, cleanup, and
  lock finalization; the run's first reserved terminal outcome still wins.
  (Requirement: R73, "停止新建", in the
  [existing-behavior follow-up](/.agents/tasks/architecture/code-organization-refactor/artifacts/product-decisions-20261002.md).)
- **A Workflow's `meta` is checked when it is submitted.** `workflow_run`
  reads the script's `export const meta` before it creates a run: missing or
  invalid metadata is refused as the caller's mistake, with no run and no
  push. The declared `name` and `description` are stored on the run record. A
  script that does not parse, and a compile or entry failure after its
  metadata, still return a `run_id` and end as a failed run with its push.
  (Requirement: [improve Workflow model visibility](/.agents/tasks/workflow/improve-workflow-model-visibility/requirement.md).)
- **Tools return receipts, work runs behind them.** Any MCP operation that can
  outlast a runtime's tool timeout (dissolve, spawns, workflow runs) returns an
  immediate acceptance receipt; completion arrives as a push, and one settled
  turn produces at most one push: exactly one while its owner still waits for
  it, none once that owner ended it. Task-dispatch receipts explicitly tell the
  caller not to poll for completion and allow a natural turn end while waiting
  for the push; operator-requested progress inspection remains available.
  (Task: [strengthen-dispatch-and-compaction-text](/.agents/tasks/mcp/strengthen-dispatch-and-compaction-text/README.md).)

## Local state and upgrades

- **Windows runs natively.** The CLI, foreground server, local admin/MCP
  communication and provider children run through shared Node/native capabilities
  without Bash, PowerShell, or WSL. The managed
  user service uses Task Scheduler Password logon without a persistent desktop
  console. Installation opens a native Windows credential dialog for the current
  account password, not a Windows Hello PIN, for a new task, login-mode conversion
  or changed launch data. Only an existing Password task with ordinal-equal
  launch data receives a prompt-free action-only update. Cancellation or a native
  error aborts registration. The native dialog fixes the current account name
  and asks only for its password; it does not require choosing an account alias.
  The password stays in the registering PowerShell
  process until passed to Task Scheduler; it does
  not enter JavaScript, arguments, environment or Dreamux configuration. The initial
  trigger remains user logon. Registration preserves existing triggers, settings,
  description and run level. The Task Action invokes the published service entry;
  Task Data owns the captured environment overrides and business command. The
  service retains unrelated Scheduler environment values; captured overrides
  win regardless of Windows key casing. `DREAMUX_ROOT`
  comes from the registered WorkingDirectory's parent, not a duplicate Data
  field or the controlling CLI's environment. The displayed `unitPath` is a native
  task identifier, not a file. Stop disables the task and reserves its Job, then
  requests cooperative shutdown from the registered-root server only after
  retaining that server as an owned Job member. The request and process-exit
  wait share a 15-second budget. Unavailable, older or hung servers still reach
  forced cleanup; remaining owned processes are terminated and awaited before
  Task.Stop completion is validated. Restart completes stop before one Run and
  waits for registered-root `server.status` with a PID belonging to the service
  Job. A service-owned caller reports handoff to an external controller rather
  than completed restart; the new server consumes the existing resumed notice.
  When service installation takes this path, its result reports `started: false`
  and `handedOff: true`; daemon install and onboard output both state that
  completion has not yet been confirmed.
  Cooperative shutdown gives Channels and open CoT cards a cleanup opportunity;
  network failure or forced termination can still prevent remote delivery.
  (Task: [native Windows support](/.agents/tasks/architecture/native-windows-support/README.md).)
- **Uninstall recursively removes the Dreamux root.** `dreamux uninstall`
  removes the managed service and the state/run/cache/log paths, then the
  root directory, including other files placed inside that root. Operator-state
  locations supplied by runtime providers are checked as normalized paths:
  removal paths inside or containing one are refused before service changes.
  Physical provider-home aliases are not resolved or separately protected
  (R76). Dry-run reports a
  no-write removal plan from existence checks; it does not promise that later
  filesystem removal will succeed.
  (R75: “先和 next 保持一致吧”, in the
  [code-organization-refactor rulings](/.agents/tasks/architecture/code-organization-refactor/rulings.md);
  owner: [state and files](/.agents/domains/state-config-and-files.md#uninstall-and-preview).)
- **Daemon startup starts enabled Dispatchers once.** Their channels and
  scheduled work start with the daemon; their Agent's provider process is
  created when needed. There is no `dispatcher.start` Command or CLI verb to
  reopen a stopped Dispatcher in the same process.
  (R11: [code-organization-refactor rulings](/.agents/tasks/architecture/code-organization-refactor/rulings.md).)
- **Serving-process shutdown is bounded.** SIGTERM, SIGINT and an accepted
  `server.shutdown` request use one process-exit owner. The command requires the
  current `expectedPid` and acknowledges acceptance without waiting for shutdown.
  The owner waits for startup before closing resources, within the same
  15-second bound. Successful shutdown exits 0; failure or deadline exits 1.
  Acceptance alone proves neither process exit nor Channel delivery.
  (Current owner: [process shutdown](/packages/dreamux/src/server/shutdown.ts);
  original signal handling delivered in [PR #460](https://github.com/excitedjs/dreamux/pull/460).)
- **Onboard rewrites known configuration wrapper fields.** A non-dry-run
  `dreamux onboard` may discard unknown wrapper fields, including fields on
  untouched entries. Untouched provider-owned `config` contents retain their
  existing round trip; loading still tolerates unknown envelope keys.
  (Requirement: R72, "不用保留", in the
  [existing-behavior follow-up](/.agents/tasks/architecture/code-organization-refactor/artifacts/product-decisions-20261002.md).)
- **Local runtime state is disposable; upgrades fail loudly.** Team, Agent, and
  Dispatcher operational state is rebuildable operational data, not a protected
  asset. On the 0.x line an incompatible shape is handled by fail-loud plus
  manual rebuild — no migrations, no lazy backfill, no old-shape fallback
  readers. (Domain: [state-config-and-files](/.agents/domains/state-config-and-files.md).)
- **A live Feishu session holds authority over its own files; a live hand edit
  is not honored.** Once a Channel session loads its routing document,
  `access.json`, or `chat-bots.json`, that in-memory value is authoritative for
  the rest of the session — an edit made to the file on disk while the
  dispatcher keeps running is not read, and the session's next write to that
  file replaces it with the held value. Stop the daemon before editing
  `access.json` by hand. (Domain:
  [state-config-and-files](/.agents/domains/state-config-and-files.md).)
- **The Config Service holds authority over `config.json` while the daemon
  runs; a live hand edit is not honored.** Once `dreamux serve` loads
  `config.json`, that in-memory value is authoritative for the rest of the
  process — an edit made to the file on disk while the daemon keeps running
  is not read, and the next `config.agents.replace` writes the held value over
  it. This is the routing document/`access.json`/`chat-bots.json` rule above
  on the same `TransactionalStore`: stop the daemon before editing
  `config.json` by hand. (Domain:
  [state-config-and-files](/.agents/domains/state-config-and-files.md).)
- **Runtime `agents[]` configuration is readable and replaceable through
  Commands.** `config.agents.get` returns the current `agents[]` in file
  shape with every secret-named value emptied; `config.agents.replace`
  validates and writes a whole new `agents[]` array, matched to the
  existing one by `id` — submitting `''` for a secret-named key keeps the
  stored value, so a caller that read-then-replaced without ever seeing a
  real secret cannot erase it. A payload the validators refuse — a wrong
  type, an out-of-set value, or a `builtin:` ref no loaded plugin contributes
  — is reported as `BAD_REQUEST` with the validator's own wording, and writes
  nothing. A replace takes effect for the next runtime launch; a runtime
  already running keeps what it launched with.
  `dispatchers[]` has no Command; it is still edited by hand with the
  daemon stopped. (Domain: [add runtime config Commands](/.agents/tasks/architecture/add-runtime-config-commands/README.md).)

- **Runtime discovery uses configured selection metadata.** `get_capabilities`
  returns runtime `id` with optional `description` and `tags`. It does not
  expose provider configuration or report an availability check. A runtime's
  optional `developerInstructions` are appended after role, plugin, and identity
  instructions at launch; configuration changes affect later launches/resumes
  without altering an already-running runtime's prompt.
  (Requirement: [simplify MCP results](/.agents/tasks/mcp/simplify-mcp-results/README.md).)

## Plugins

- **Plugins are opt-in through config.** An operator enables a plugin by
  listing it in the optional top-level `plugins[]` (`builtin:<id>` or
  `npm:<package>[#export]`, optionally with a plugin-owned `config` block). A
  config without `plugins[]` behaves as before; the built-in Feishu channel and
  the Codex, Claude Code, and unAgent runtimes are always loaded and never
  listed. A plugin that fails to load, a duplicate
  plugin or provider name stops `dreamux serve` with an error naming the
  plugin. The current implementation ignores a plugin's `config` block when
  the plugin has no config reader; whether to retain this rule remains open in
  the [refactor requirement](/.agents/tasks/architecture/code-organization-refactor/requirement.md).
  A plugin callback that
  fails while an agent launches is logged and skipped, and the launch goes on
  without that plugin's additions. (Domain: [plugins](/.agents/domains/plugins.md).)
- **Plugins can extend Agent launches.** Launch hooks can append prompt
  instructions, skill sources, and MCP servers (`mcpServers`) for the
  Dispatcher, a TeamLeader, or a TeamMate. A `teammateLaunch` tap receives the
  TeamMate's name and owning Team ID, if it has one. For an ordinary
  TeamMate, `suppressDefaultMemberChannel` removes the default member MCP
  channel and automatic completion reports to its owner. Plugin-provided
  MCP servers remain available. (Domain:
  [plugins](/.agents/domains/plugins.md).)
- **Plugins can request a TeamLeader launch refresh on input.** The
  `leaderInput` hook receives the trusted input origin and text for every
  non-duplicate submitted TeamLeader input and can request a launch refresh
  that reruns `leaderLaunch` and directly stops the live runtime while
  preserving the runtime session (settling any active turn as `stopped`).
  Concurrent ordinary inputs and TeamMate completions arriving during the
  refresh swap wait on the swap and join the replacement generation, while
  ordinary inputs during normal active turns without refresh remain
  non-blocking. While a refresh is composing or queued, a retiring turn's
  `turn.ended` activity still projects (marked `continues: true`) so Channels
  can render any failure reason without prematurely closing the open turn card.
  An interrupt cancels a refresh submission composing launch options or in
  runtime teardown: an interrupt during `compose()` aborts cleanly before
  teardown without replacing the runtime or firing `onAccepted` (preserving the
  live runtime's event lease), while a refresh that has already entered runtime
  teardown (`recycleForLaunchRefresh`) keeps its committed options for the next
  runtime start. (Domain:
  [plugins](/.agents/domains/plugins.md); task:
  [refactor plugin platform and Swarm](/.agents/tasks/architecture/refactor-plugin-platform-and-swarm/README.md).)
- **Swarm is an optional external plugin.** Operators can enable
  `@excitedjs/dreamux-plugin-swarm` with
  `npm:@excitedjs/dreamux-plugin-swarm`. The plugin handles Swarm activation
  and orchestration through the Team hook and member interfaces. (Domain:
  [plugins](/.agents/domains/plugins.md#external-swarm-plugin); task:
  [external Swarm plugin](/.agents/tasks/architecture/external-swarm-plugin/README.md).)
- **A plugin can adjust a Team's creation parameters.** Before a Team is
  built from a `team.create` request that is not a replay of an already
  accepted one, a plugin may change the requested name prefix, intent, leader
  identity/prompt/skill sources, or repository; an already-accepted request
  never re-runs this. (Domain: [plugins](/.agents/domains/plugins.md).)
- **The bootstrap plugin keeps a Dispatcher-only profile and personal Markdown
  memory.** `@excitedjs/dreamux-plugin-bootstrap` ships bundled with
  `@excitedjs/dreamux` (opt-in via `plugins: ["builtin:bootstrap"]`). A
  Dispatcher whose cwd lacks `.workspace/identity.md` or `.workspace/user.md`
  is told at start to offer the user to create them together (the guide is also
  written to `.workspace/bootstrap.md`). Once both files exist, the Dispatcher
  (from its next start) receives both files plus personal memory guidance, and
  `bootstrap.md` is removed. An optional `.workspace/memory.md` file maintained
  by the Dispatcher (and editable by the user) is injected at Dispatcher launch
  whenever non-empty — including while onboarding — and its absence never
  triggers `bootstrap.md`. TeamLeaders and TeamMates receive nothing from
  `builtin:bootstrap` (TeamLeaders rely on their runtime provider's own memory
  system instead of inheriting `.workspace/user.md` or `identity.md`).
  (Domain: [plugins](/.agents/domains/plugins.md#built-in-bootstrap-plugin);
  task: [Dispatcher secretary and bootstrap](/.agents/tasks/architecture/dispatcher-secretary-and-bootstrap/README.md).)
- **Doctor lists plugins.** `dreamux doctor` prints one line per loaded plugin
  (its source, the providers it contributed, the top-level hooks it tapped); a
  plugin load failure shows as one failed line in place of those lines. Feishu extensions (tools and
  card actions another plugin added to the Feishu channel) are listed on the
  diagnostic line of each configured Feishu channel, and are not listed when
  no Dispatcher has a Feishu channel. (Domain: [plugins](/.agents/domains/plugins.md),
  [channel](/.agents/domains/channel.md#feishu-extensions).)

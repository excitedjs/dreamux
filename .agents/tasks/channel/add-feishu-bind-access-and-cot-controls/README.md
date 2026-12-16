# Add Feishu bind_channel group access controls and Team-scoped /cot toggle

## Current state

- Goal: Allow Dispatcher and TeamLeader `bind_channel` to opt a whole group into trust and per-group mention policy, and add Team-scoped `/cot` on/off/status control
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/channel/add-feishu-bind-access-and-cot-controls/requirement.md)
- Final solution: [Final technical solution](/.agents/tasks/channel/add-feishu-bind-access-and-cot-controls/technical-design/final.md)
- Verification: [Verification](/.agents/tasks/channel/add-feishu-bind-access-and-cot-controls/verification.md)
- Solution review Issue: Not created.
- Blockers: None.
- Next action: None.
- Related tasks: [Feishu Access Foundation Records](/.agents/tasks/channel/feishu-access-foundations/README.md), [Feishu conversation-of-thought cards](/.agents/tasks/channel/feishu-cot-conversation-cards/README.md), [Stream opt-in reasoning into Feishu COT](/.agents/tasks/channel/stream-cot-reasoning/README.md), [Feishu slash commands](/.agents/tasks/channel/add-feishu-slash-commands/README.md).

## Operator decisions

- 2026-12-16 (interactive card — Feature 3 `/cot` semantics): Operator selected `"开关该 Team 的整个 COT 卡片 (Recommended)"` — `/cot on` / `/cot off` toggles the addressed Team's entire Feishu COT progress card on or off (default on, keeping existing redaction and channel `cot.reasoning` rules); `/cot` reports current status.
- 2026-12-16 (chat instruction — unmentioned group `<reminder>`): Operator required that when `require_mention` is `false` and a group message arrives without `@-mentioning` the bot, the `<reminder>` must explicitly inform the model that the message did not `@-mention` it and let it decide whether to reply in the group rather than replying to every message.
- 2026-12-16 (interactive card — unmentioned group trigger strategy): Operator selected `"OpenClaw 风格：全部送入模型由 reminder 压制回复"` — under `require_mention: false`, all authorized human group messages (including messages `@-mentioning` others) are delivered to the model to keep full group context, relying on `UNMENTIONED_GROUP_CHANNEL_REMINDER` to suppress unneeded replies.
- 2026-12-16 (chat refinements — default COT & unmentioned aggregation/throttling): Operator required (1) when a group has `require_mention: false`, the bound Team's COT defaults to off (still overridable per Team via `/cot on|off`); and (2) unmentioned messages under `require_mention: false` must be aggregated and throttled to prevent context explosion in busy groups.
- 2026-12-16 (chat ruling — topic-group handling under `require_mention: false`): Operator chose Option A (`"先 A 吧。简单一些？"`) — keep `bind_channel` (whole-group) and `access.json` group-level `require_mention` without expanding `bind_collaboration_space` or topic-only binds, and protect topic groups by requiring `@-mention` for unbound topics (`plan.kind !== 'bound'`) so casual unmentioned topics never auto-provision Teams or flood the Dispatcher Agent; already-bound topics (`plan.kind === 'bound'`, exact topic bind or whole-group inherited) work without `@-mention` and batch per `(chat_id, thread_id)`.
- 2026-12-16 (interactive card feedback — TeamLeader `bind_channel`): Operator ruled `"teamleader 自己的 bind 也开放。我有这个场景"` — expose optional `trust_group` and `require_mention` on TeamLeader's self-service `bind_channel` (`leaderBindChannelDef`) as well as Dispatcher's `bind_channel`, strictly scoped to whole-group binds on free or already-own chats (refusing chats with another Team's whole-group or topic bindings, Collaboration Space containers, topic-only binds, and `group.policy: "block"` loosening; keeping `/bind` and `bind_collaboration_space` routing-only).
- 2026-12-16 (interactive card feedback — unmentioned aggregation cooldown): Operator ruled `"聚合冷却增加到 1min，并且可以通过配置覆盖。不需要每个群单独配置，目前有一个全局的就够了"` — raise default unmentioned-group aggregation cooldown to `60_000` ms (`1m`) and expose optional channel-global `unmentioned_cooldown_ms` (non-negative integer, default `60000`) on `builtin:feishu` channel config (`dispatchers[].channels[].config`), with no per-group cooldown override.
- 2026-12-16 (interactive card feedback — TeamLeader rebind takeover & non-inheritance): Operator ruled `"Team leader  的 bind channel ，可以把自己换绑到另外一个群，就是比如说这个群之前有团队绑定过，然后他可以把自己继续绑上去。但是那几个参数不传的话，并不是继承上一个团队的选项，而是还是按照默认值的方式去做。简单来说就是上一个团队给这个群开了 trust，关了 required mention，下一个团队把自己绑定到这个群的时候，没有传这两个参数，并不继承上一个团队的设置"` — allow TeamLeader `bind_channel` to bind itself onto a chat even if another Team was previously bound there (while keeping no `team_name` parameter and keeping `requireOwner` on `unbind_channel`), and store `bind_channel`'s optional `trust_group` and `require_mention` on the whole-group binding row itself (combined with `access.json` at the gate) so switching to a different Team without those options — or unbinding/dissolving the old Team — resets cleanly to defaults without inheriting the previous Team's settings or clobbering manual `access.json` entries.

## Development approval

- Status: Granted.
- Approved requirement: [Current requirement](/.agents/tasks/channel/add-feishu-bind-access-and-cot-controls/requirement.md)
- Approved solution: [Final technical solution](/.agents/tasks/channel/add-feishu-bind-access-and-cot-controls/technical-design/final.md)
- Card and approving response: Interactive development-authorization card sent after recording the binding-owned group access and TeamLeader takeover design; operator selected `"批准方案并开始开发 (Recommended)"` at `2026-12-16 19:40:14 +08:00`.
- Approved implementation boundary: `@excitedjs/feishu-channel` source and tests, user docs (`docs/usage.md`, `docs/configuration.md`), maintenance skill references (`feishu-access-v3.md`, `builtin-feishu.md`), `.agents/` KB closeout, and Rush `minor` change files for `@excitedjs/feishu-channel` and `@excitedjs/dreamux`. No Core runtime/command, `@excitedjs/dreamux-types`, or `@excitedjs/feishu-transport` contract changes; no live host edits, merges, releases, or restarts.

## Delivery

- Pull request: [#512](https://github.com/excitedjs/dreamux/pull/512) (targeting `next`).
- Knowledge closeout: Done (`docs/usage.md`, `docs/configuration.md`, `packages/dreamux/skills/dispatcher/dreamux-maintenance/references/{builtin-feishu,feishu-access-v3}.md`, `packages/channel/feishu-channel/{README,CLAUDE}.md`, `.agents/product/README.md`, `.agents/domains/{channel,feishu-pairing-access}.md`).

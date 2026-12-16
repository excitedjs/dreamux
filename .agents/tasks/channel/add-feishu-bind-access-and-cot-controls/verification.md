# Verification

## Local gates run after final review-fix edits

- `node common/scripts/install-run-rush.js build`: PASS (all workspace packages)
- `node common/scripts/install-run-rush.js lint`: PASS (ESLint including `max-lines` and `n/no-sync`, plus Prettier check across all packages)
- `node common/scripts/install-run-rush.js typecheck:tests`: PASS (all packages)
- `node common/scripts/install-run-rush.js test --only @excitedjs/feishu-channel`: PASS
- `node common/scripts/install-run-rush.js test`: PASS (all workspace packages)
- `node .agents/scripts/check.mjs`: PASS
- `git diff --check`: PASS

## Independent review findings addressed

An independent reviewer (`gpt-astra`) audited the full diff and reproduced five concrete edge-case issues, all fixed and covered by regression tests in `tests/feishu-bind-access-ingress.test.ts`:

1. **TOCTOU re-authorization on async inbound paths**: Re-verified committed `access.decide(inbound, groupAccessForChat)` after `projectInbound` (before slash commands such as `/dissolve`), after enrichment (before ordinary delivery), and both pre- and post-enrichment on flushed/drained unmentioned batches; cleared buffered batches on route changes (`onRouteChanged`) and disallowed automatic provisioning and Dispatcher fallback on unmentioned batches.
2. **Batcher concurrency races with arriving `@-mentions`**: Drained buffered unmentioned messages synchronously before `projectInbound` (prior to `getChatMode`) and tracked per-conversation flush generations so an in-flight batch awaiting enrichment is superseded cleanly if a newer `@-mention` or route change lands first.
3. **Post-XML-escaping rendered char cap**: Added `renderCappedBatchBlocks` over formatted blocks so escaped sequences (`&` -> `&amp;`) cannot exceed the 24,000-char budget.
4. **Uniform Team-wide COT toggle across multi-group bindings**: Removed per-chat branching from `isTeamCotEnabled` / `FeishuCotControl` so anchor opening, activity handling, and `/cot` status always agree when one Team serves both a `require_mention: false` group and an ordinary group.
## Devbox PR #512 review findings addressed (Round 2)

All 5 blockers, 5 non-blocking/clarification items from Devbox review `6371282852`, and the allowlisted public-progress `/cot` security boundary were fixed and covered by isolated regression tests:

1. **Topic ownership preservation & mixed parent/topic isolation (`4945935961`, `4945935978`, `4945936043`)**: Restored `requireOwner` on TeamLeader topic binds (checked against both exact `existing.team_name` and inherited `displaced.servingTeamName` in `FeishuRouting.bind`), refused TeamLeader whole-group `groupAccess` when another Team owns an exact topic in the chat, scoped `groupAccessForTarget(target)` so whole-group overrides never bleed onto exact topic bindings (including card clicks), and scoped Team COT default detection strictly to each Team's own rows (`hasNoMentionBindingForTeam`) so parent overrides never silently break another Team's active COT card.
2. **In-flight batcher coordination, map cleanup, & hard char cap (`4945935988`, `4945936001`, `4945936033`, `4945936028`)**: Replaced `generations` with `inFlight` tracking + `waitForInFlight` so arriving `@-mentions` wait for an already-fired flush rather than silently dropping it or racing ahead of it; re-checked `!handle.isValid()` and route/Team identity synchronously right after the final `filterAuthorizedUnmentioned` await; fixed `clearChat(chatId)` to match `target.chatId` across `buckets`, `inFlight`, and `lastFlushedAt`; made `drain` write-free when no bucket exists and lazily pruned expired cooldowns; enforced `maxChars` as a hard rendered ceiling (accounting for `<omitted>` prefix, newline separators, and UTF-16-safe single-block truncation).
3. **Post-`learnTopicRoot` re-authorization & route pinning (`4945936014`)**: Re-verified sender authorization and pinned `expectedTeamName` across `learnTopicRoot` (`fillTopicRoot`) for both slash commands and ordinary group submissions.
4. **Strict `/bind` and `/cot` argument/flag validation (`4945936021`)**: Captured parsed option flags in `detectFeishuSlashCommand` and explicitly rejected unsupported flags and extra positional args on `/bind` and `/cot` with usage replies and zero mutation.
5. **Fail-closed unknown `group.policy` on `/introduce` (`4945936056`)**: Rejected unrecognized `group.policy` values in `introduceDenyReason` with `'invalid_group_policy'` and gated `observeBots` binding-trust on recognized non-block policies.
6. **Allowlisted public progress projection for `/cot on` & `trust_group` Teams**: Replaced `isTeamCotEnabled` with `teamCotMode` (`'off' | 'public_progress' | 'standard'`), omitting private reasoning (even when global `cotReasoning: true`), raw assistant text, raw input content, raw tool summaries/invocations/arguments/items/results/errors, and raw turn-end reasons while keeping opening status, public tool action/name labels with `Completed`/`Failed`, compaction/interrupt/token-usage summaries, automated notice labels, and final `reply` intact. Covered by positive and negative synthetic-marker tests.

## Devbox PR #512 re-review findings addressed (Round 3)

All 9 inline findings from Devbox review `6371911749` were fixed and covered by isolated regression tests:

1. **Same-Team exact-topic inheritance (`4946433313`)**: `groupAccessForTarget(target)` now inherits parent whole-group `trust_group` / `require_mention` overrides when an exact topic is owned by the same Team as its parent group (for messages and card clicks), while keeping cross-Team exact topics strictly isolated.
2. **Concurrent Space provisioning (`4946433248`)**: Introduced typed `FeishuExpectedRoute` (`bound` | `provision` | `dispatcher`) so concurrent first mentions in an unbound Collaboration Space topic legitimately accept the same Space's newly installed topic Team (creating 1 Team and submitting both messages) while still blocking unrelated manual rebinds.
3. **Drained-sender final re-authorization, mention-failure restore, & pre-enqueue ordering (`4946433262`, `4946433322`)**: Re-verified every included drained sender after `buildSubmission` (rebuilding without revoked senders before `deliver`), restored still-eligible drained events when a carrying mention fails on an unchanged route (never replaying revoked senders), and added `beginPendingEnqueue`/`snapshotPendingEnqueues` so earlier unmentioned arrivals cannot overtake later mentions.
4. **Chained in-flight batch invalidation & XML-safe truncation (`4946433273`, `4946433333`)**: Tracked all active flights in `allInFlight` so `clearChat` invalidates every chained flight (head and tail); replaced surrogate-only truncation with XML tag/entity/surrogate-safe `truncateXmlSafe` and accurate `keptCount` on tiny budgets.
5. **Post-rejection Dispatcher fallback guard (`4946433288`)**: Re-checked post-cleanup route (`postPlan.kind === 'dispatcher'`) and `canFallbackToDispatcher()` before falling back after `TEAM_NOT_FOUND`/`TEAM_CLOSED`, preventing fallback on a rebound chat or via removed binding-level `trust_group`.
6. **COT delivery-stage outbox quarantine, public destination floor, & `/cot on` mode-switch text (`4946433300`, `4946433308`)**: Scoped `CotPresentation` with immutable `mode`, `generation`, and `quarantined`; enforced `canDeliver` in `CotCardWriter` before `io.create` and `io.append` (clearing queued content and sending terminal-only `RUN_FINISHED` when quarantined); added `onCotPolicyChanged` across `/cot` toggles, trust changes, and route releases; enforced chat-level `public_progress` floor whenever a chat carries an active `trust_group: true` binding; distinguished `modeChangedOnly` in `/cot on` reply text.

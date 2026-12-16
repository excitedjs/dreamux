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

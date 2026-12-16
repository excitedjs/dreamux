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
5. **Channel KB alignment**: Updated `.agents/domains/channel.md` for TeamLeader `bind_channel` self-takeover while retaining `requireOwner` on `unbind_channel`.

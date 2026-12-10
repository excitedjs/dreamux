# Requirement

## Initial request

- Evolve Dreamux's Dispatcher so it works well as a personal executive secretary ("秘书") that handles everyday operational tasks and cross-team coordination when the operator is away, while letting the operator jump directly into any Team's bound conversation to work directly with its TeamLeader whenever desired.

## Current alignment

- Status: Confirmed with operator through iterative discussion and interactive decision cards.
- Confirmed current behavior and evidence:
  - `packages/dreamux/src/service/team/mcp.ts` currently exposes `create`, `send`, `list`, `status`, `history`, and `dissolve` on the Dispatcher's `team` MCP server, with no `team.last` tool on `next`. Draft PR #496 (Slice 2) already implemented and reviewed `team.last` (cold read of a TeamLeader's recent activity via `readAgentActivity`, plus removing the 3 duplicate status fields from `teammate.last` MCP output).
  - `packages/dreamux/src/service/team/leader-mcp.ts` exposes only `status` and `dissolve` to a TeamLeader. Unlike ordinary TeamMates (`packages/dreamux/src/service/agent/member-mcp.ts`), a TeamLeader has no structural way to message its owning Dispatcher upward. PR #496 explicitly excluded upward TeamLeader reporting under an earlier Weixin-focused single-track ruling; the operator has now explicitly superseded that ruling for this task.
  - `packages/dreamux/src/service/dispatcher-service/base-prompt.ts` frames the Dispatcher narrowly as a code-work coordinator, and `packages/dreamux/skills/dispatcher/dispatcher-workflow/SKILL.md` does not explain the secretary + autonomous-Team dual-track operating model (`team.send` async mail / `appended` semantics, non-interference with direct operator-to-TeamLeader work, handling upward TeamLeader mail without ping-pong loops, and on-demand `team.last` inspection).
  - `packages/plugins/bootstrap/` (`builtin:bootstrap`) currently injects `.workspace/identity.md` and `.workspace/user.md` into both the Dispatcher and every TeamLeader (`dispatcher.hooks.team` -> `team.hooks.leaderLaunch`), has no personal memory file, is marked `shouldPublish: false` in `rush.json`, and is only a `devDependency` of `@excitedjs/dreamux` (no released build has ever shipped it, though a historical alpha exists on npm).
- Desired outcome:
  - The Dispatcher serves cleanly as the operator's personal secretary and cross-team exception coordinator without becoming a central task ledger, acceptance bottleneck, or supervisor state machine.
  - Each TeamLeader remains the autonomous delivery owner for its Team, can proactively message its owning Dispatcher when something crosses Team boundaries, and relies on its runtime provider's own memory rather than the Dispatcher's personal workspace profile/memory.
  - The Dispatcher can cold-read a named TeamLeader's recent activity (`team.last`) on demand when the operator asks or an expected completion callback is overdue.
  - `builtin:bootstrap` is reused (no new plugin), scoped strictly to the Dispatcher as its personal profile + Markdown memory plugin, and published/bundled as a runtime dependency of `@excitedjs/dreamux`.
- Desired behavior:
  1. **Port `team.last` from PR #496 Slice 2**:
     - Add `team.last` to the Dispatcher's `team` MCP server (no admin Command): cold read of one TeamLeader's recent assistant messages and optional tool activity (`team_name`, `limit`, `cursor`, `include_tools`), reading a live held Team's leader identity and running launch in one synchronous step and reading non-materialized or closed Teams from persisted identity without building a Team or starting a runtime.
     - Remove the 3 duplicate status fields (`status`, `runtime_status`, `last_error`) from `teammate.last` MCP structured output (kept on the `teammate.last` admin Command).
  2. **Add `TeamLeader -> owning Dispatcher` upward peer messaging**:
     - Expose `message_dispatcher` on the TeamLeader's bound `team` MCP server (`packages/dreamux/src/service/team/leader-mcp.ts`) taking `{ prompt }`, targeting only this Team's owning Dispatcher, checked once by the Team fence (`admitTeam`) and once by the owning Dispatcher's `submitInput` fence.
     - Submit with `source: AGENT_TASK_SOURCE`, `reminder: AGENT_PEER_REMINDER`, structural `attrs: { from: leader_name, team: team_id }` (bound from the Team record; extra properties rejected by MCP schema `additionalProperties: false`), and `notice: { kind: 'teammate_message', producer: leader_name }`.
     - Return an admission receipt via `submissionReceipt` (mapping `appended` to `submitted` via `toSubmissionResult`, consistent with `member-mcp.ts`) stating that it is an admission receipt, not a response or completion, and a reply arrives only if the Dispatcher explicitly sends one. No automatic reply loop and no completion push-back to the TeamLeader.
  3. **Align Dispatcher and TeamLeader prompts and skills**:
     - Keep `base-prompt.ts` (`DREAMUX_DISPATCHER_BASE_INSTRUCTIONS` and `DREAMUX_DISPATCHER_APPEND_INSTRUCTIONS`) focused on role identity and boundaries: personal secretary + Dreamux coordinator, direct execution of everyday operational requests that fit the turn while keeping code-repository work delegated to TeamMates/Teams unless explicitly asked, and non-interference with autonomous Teams (no mandatory review/acceptance gate).
     - Put dual-track coordination methodology in `packages/dreamux/skills/dispatcher/dispatcher-workflow/SKILL.md` (and expand its frontmatter trigger + add a pointer from `team.last` so it actually loads when inspecting Teams or receiving TeamLeader messages): exception-based follow-up, no acknowledgment ping-pong replies to TeamLeader mail, peer-authority limits (answer from facts/standing preferences, escalate real user decisions, never approve on the user's behalf), on-demand `team.last` inspection (when asked or when an expected completion is overdue, noting its visibility limits), and `team.send` async mail semantics (`appended` produces no separate completion callback; plaintext may appear on the Team's bound conversation surface; never override direct user instructions to a TeamLeader).
     - Update `teamLeaderSystemPrompt` in `packages/dreamux/src/service/team/leader.ts` to name `message_dispatcher` in the `team` MCP summary, state delivery semantics clearly (Dispatcher-initiated turns automatically push the final response back to the Dispatcher; user/channel turns do not), and guide TeamLeaders to use `message_dispatcher` only for cross-team facts/coordination or user decisions unreachable in their own conversation — never for routine progress updates or repeating a Dispatcher-initiated turn's final answer.
  4. **Reuse, scope, and ship `builtin:bootstrap` as Dispatcher-only profile + personal Markdown memory**:
     - Remove `dispatcher.hooks.team` / `team.hooks.leaderLaunch` tapping from `packages/plugins/bootstrap/src/index.ts` so only the Dispatcher receives `builtin:bootstrap` output; TeamLeaders and TeamMates receive nothing. (Document clearly as a user-visible behavior change that Teams working directly with the user rely on their provider's native memory and no longer inherit `user.md` / `identity.md` from `bootstrap`.)
     - Keep `.workspace/identity.md` and `.workspace/user.md` (and `.workspace/bootstrap.md` while either is missing) backward compatible.
     - Add optional `.workspace/memory.md` (Dispatcher-owned concise personal Markdown notes, injected at Dispatcher launch whenever present and non-empty — including when a profile file is missing during onboarding; missing `memory.md` never triggers `bootstrap.md`). Include clear guidance that the Dispatcher may update `.workspace/memory.md` directly without asking, that the user may also edit `.workspace/` files directly (on-disk file is authoritative over the startup snapshot), and to keep it scannable rather than mirroring Team-internal work logs.
     - Publish and bundle `@excitedjs/dreamux-plugin-bootstrap`: set `shouldPublish: true` in `rush.json`, move `@excitedjs/dreamux-plugin-bootstrap` from `devDependencies` to `dependencies` in `packages/dreamux/package.json`, update the Rush lockfile, packaging tests, `dreamux-maintenance` docs, package README, and public `docs/`.
- Scope:
  - `@excitedjs/dreamux`: `service/agent/activity.ts`, `service/agent/mcp.ts`, `service/team/*` (including extracting `settleTeamWorktreeCleanup` to keep `service.ts` under the 700-line ESLint cap), `service/dispatcher-service/index.ts`, `service/dispatcher-service/base-prompt.ts`, `skills/dispatcher/dispatcher-workflow/SKILL.md`, `skills/dispatcher/dreamux-maintenance/*`, `package.json`, and tests/helpers.
  - `@excitedjs/dreamux-plugin-bootstrap`: `src/index.ts`, `src/guide.ts`, `tests/bootstrap.test.ts`, `README.md`, `package.json`.
  - Monorepo config, lockfile, docs, & release notes: `rush.json`, `common/config/rush/pnpm-lock.yaml`, `docs/{configuration,architecture,development}.md`, Rush change files under `common/changes/`.
  - KB closeout under `.agents/`.
- Non-goals:
  - No new plugin package (explicit operator ruling: reuse `builtin:bootstrap`).
  - No central task ledger, no task/acceptance state machine, no Dispatcher verification gate over every Team's deliverables.
  - No dated daily-log file convention (`memory/YYYY-MM-DD.md`) without a reader in v1 — keep personal memory strictly to `.workspace/memory.md`.
  - No ambient heartbeat/watchdog scanning all Teams, no "away mode" toggle, no fake headless `ChannelProvider`, no per-turn origin tracking, no Feishu-specific COT isolation hack or changes to `@excitedjs/dreamux-types` / `@excitedjs/feishu-channel`.
  - No porting of PR #496 Slice 3 (`dreamux plugin` / `channel add` CLI).
  - No change to `deliverCompletionToDispatcher: false` on public Channel/admin `team.create` and `team.submit` Commands.
- Constraints and invariants:
  - Preserve strict layer order in `packages/dreamux/.dependency-cruiser.cjs` (`service/team/` never imports `service/dispatcher-service/`).
  - Preserve the 700-code-line ESLint cap on every source file (`packages/dreamux/src/service/team/service.ts` included) without loosening lint.
  - Preserve all `mcp-tool-descriptions.test.ts` gates (every MCP input property has a description, no top-level `anyOf`/`oneOf`/`allOf`, Dispatcher prompts keep `Load \`dreamux-maintenance\`` and omit `dispatcher-workflow` and `RULES_OWNED_ELSEWHERE` fragments such as `do not poll`, skill frontmatter omits `before using`).
  - Preserve provider neutrality in Core prompts, skills, and MCP descriptions (no Feishu hardcoding).
  - Keep `packages/plugins/bootstrap` depending only on `@excitedjs/dreamux-types` (never on `@excitedjs/dreamux` or runtime `tapable`).
  - No synchronous blocking IO in `packages/*/src/**`.
  - 0.x Rush change-file rule: never use `type: major`; no `BREAKING:` note because all persisted files remain readable without manual migration.
  - Public-repo anti-leak guardrail (`gitleaks` + `check-internal-content.mjs`) passes without `--no-verify`.

## Acceptance criteria

1. `team.last` on the Dispatcher's `team` MCP server reads a TeamLeader's recent assistant messages (and tool records when `include_tools: true`) without materializing a dormant/closed Team or starting a runtime, and `teammate.last` MCP output no longer duplicates `status`, `runtime_status`, or `last_error`.
2. `team.message_dispatcher` on the TeamLeader's `team` MCP server submits a peer message to the Team's owning Dispatcher through one Team admission check (`admitTeam`) and one Dispatcher admission check (`submitInput`), with `source: 'task'`, `reminder: AGENT_PEER_REMINDER`, `attrs: { from: leader_name, team: team_id }`, and `notice: { kind: 'teammate_message', producer: leader_name }`; rejects extra/forged properties at the MCP schema boundary; refuses closed/dissolving Teams and shutting-down Dispatchers; returns an admission receipt without automatic reply loop; and follows ordinary runtime admission when the Dispatcher is idle or busy (including Codex `appended` mapped to `submitted`).
3. Both `DREAMUX_DISPATCHER_BASE_INSTRUCTIONS` and `DREAMUX_DISPATCHER_APPEND_INSTRUCTIONS`, `dispatcher-workflow/SKILL.md`, and `teamLeaderSystemPrompt` reflect the secretary + autonomous-Team dual-track model without violating `model-facing-writing.md` or `mcp-tool-descriptions.test.ts`, and prevent duplicate-delivery/acknowledgment ping-pong loops.
4. `builtin:bootstrap` taps only `dispatcher.hooks.launch` (never `dispatcher.hooks.team` / `team.hooks.leaderLaunch`), remains backward compatible with `.workspace/identity.md` + `.workspace/user.md`, injects non-empty `.workspace/memory.md` on both complete-profile and onboarding-guide Dispatcher launches without requiring it during onboarding, is marked `shouldPublish: true` in `rush.json`, is listed in `@excitedjs/dreamux`'s `dependencies`, and has synchronized lockfile, `dreamux-maintenance` docs, public `docs/`, and boundary/packaging tests.
5. `rush update`, `rush build`, `rush smoke-built-cli`, `rush typecheck`, `rush typecheck:tests`, `rush lint`, `rush test`, `rush change --verify --target-branch origin/next --no-fetch`, and `node .agents/scripts/check.mjs` all pass.

## Decisions and unknowns

- Confirmed operator decisions:
  - Rejected central task ledger / state machine / Dispatcher verifying every Team's deliverables: *"太依赖工程手段了，你还发明了一个状态机。另外还有一个巨大的悖论，就是 supervisor 去核验 team 的产出，那所有任务的并发上限就是 supervisor 自己的注意力。"*
  - Accepted the secretary + autonomous-Team model with `team.last` ported from PR #496, `TeamLeader -> Dispatcher` upward messaging, and Dispatcher-only `bootstrap`: *"我觉得像样多了。之前有一个weixinchannel 的 PR，里面已经实现了 team.last 和 team往上汇报了。你直接拿过来就行。bootstrap 本质上也是做账本，我倒是觉得 这个账本应该只有 dispatcher 自己可以用，teamleader 应该用 provider 自带的记忆系统。"*
  - Confirmed via interactive card: add `TeamLeader -> Dispatcher` upward peer messaging (`"补上 Leader→Dispatcher (Recommended)"`), superseding PR #496's earlier single-track ruling; scope `builtin:bootstrap` to Dispatcher-only and publish/bundle it (`"收口仅给 Dispatcher 并随包发布 (Recommended)"`).
  - Confirmed no new plugin package: *"要不就别做新插件了，直接复用 bootstrap 。名字其实也沾点边。"*
- Operational check before merge:
  - A historical alpha (`0.0.1-alpha.g389f1e563869`) exists on npm for `@excitedjs/dreamux-plugin-bootstrap`, proving the package exists on npm, while current npm OIDC trusted-publisher settings (`excitedjs/dreamux`, workflow `release.yml`) cannot be verified from the public registry metadata and must be confirmed by the operator before merging to `next`.
- Blocking unknowns:
  - None. Independent reviews from GPT-Astra and Claude have been reconciled; ready for operator development-authorization card.

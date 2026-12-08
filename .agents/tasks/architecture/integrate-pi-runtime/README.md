# Integrate Pi runtime

## Current state

- Goal: Integrate Pi coding agent as an external Dreamux Agent Runtime provider (`@excitedjs/agent-runtime-pi`) driving `pi --mode rpc`
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/architecture/integrate-pi-runtime/requirement.md)
- Final solution: [External Pi RPC provider](/.agents/tasks/architecture/integrate-pi-runtime/technical-design/final.md)
- Verification: [Verification record](/.agents/tasks/architecture/integrate-pi-runtime/verification.md)
- Solution review Issue: Not created.
- Blockers: None.
- Next action: Deliver PR targeting `next` and await required CI and operator merge authorization.
- Related tasks: Builds on [Providerization Epic Records](/.agents/tasks/architecture/providerization-epic/README.md) and aligns config shape with [Align agent-runtime provider config options](/.agents/tasks/architecture/align-provider-config-options/README.md).

## Stage decisions

- 2026-12-01 clarification (item 1 — distribution form): Operator selected
  "外部 npm provider (Recommended)" on the distribution-form card, confirming
  an external standalone npm provider package
  (`@excitedjs/agent-runtime-pi` under `packages/agent-runtime/pi`, loaded via
  `npm:@excitedjs/agent-runtime-pi`, not depended on by `@excitedjs/dreamux` and
  not in `ALWAYS_LOADED_PLUGIN_REFS`).
- 2026-12-01 clarification (item 2 — integration mode): Operator selected
  "子进程 pi --mode rpc (Recommended)" on the integration-mode card, confirming
  a resident `pi --mode rpc` child-process provider depending only on
  `@excitedjs/dreamux-types` and `@excitedjs/dreamux-utils`.
- 2026-12-01 review Round 1 adjudication: Operator ruled to namespace Core MCP
  servers ("我推荐你加一个 namespace，而不是裸注入 cron 这类 mcp server" ->
  `dreamux-<name>` prefix in `mcp-extension.ts`), defer auxiliary N3 background
  usage alignment ("N3 其实没必要那么实时对齐，这只是个辅助信息而已"), defer
  optional `/handoff` extension B7b, and fix all 13 remaining findings
  ("按此清单开始修复 (Recommended)").
- 2026-12-01 review Round 2 adjudication: Operator selected
  "修 9 项，extra_args 保持透传", ratifying 9 fixes and keeping `extra_args` as
  verbatim passthrough consistent with `codex` and `claude-code`.
- 2026-12-01 review Round 3 adjudication: Operator selected
  "修复全部 5 项 (Recommended)" for the 5 residual edge cases.
- 2026-12-01 review closeout: Operator selected
  "接受现状并记录限制，进入提 PR (Recommended)", accepting the implementation
  with the two remaining Pi RPC custom-extension protocol boundaries documented
  in `README.md` Known Limitations and `verification.md`, and authorizing
  knowledge closeout and PR delivery.
- 2026-12-01 scope re-approval (`outputSchema`): After inspecting Pi 1.7.0
  source and official `examples/extensions/structured-output.ts`, operator
  selected "批准方案并立即实现 (Recommended)" on the re-approval card,
  authorizing adding neutral `outputSchema` support inside this same PR via
  Pi's official terminating-tool extension pattern
  (`dreamux_structured_output` with `constrainedSampling` + `terminate: true`,
  passed via `DREAMUX_PI_OUTPUT_SCHEMA` child env, failing turns loudly if
  omitted).

- 2026-12-09 release decision (`shouldPublish`): During alpha prerelease of the
  monorepo, `@excitedjs/agent-runtime-pi` had not yet been bootstrapped on npm
  for OIDC trusted publishing. Operator ruled "先不发他了", holding
  `@excitedjs/agent-runtime-pi` at `shouldPublish: false` in `rush.json` until
  one-time npm bootstrap and OIDC trusted-publisher setup are completed.

## Development approval

- Status: Granted on 2026-12-01 (14:27+08:00) through the interactive
  solution-and-development-authorization card and amended on 2026-12-01
  (18:01+08:00) through the `outputSchema` re-approval card; operator answered
  "批准方案并立即实现 (Recommended)".
- Approved implementation boundary: New external package
  `packages/agent-runtime/pi/**` (`@excitedjs/agent-runtime-pi`), `rush.json`
  registration + lockfile update, maintenance/docs updates
  (`packages/dreamux/skills/dispatcher/dreamux-maintenance/references/config-envelope.md`,
  `docs/configuration.md`), KB domain updates at knowledge closeout, and Rush
  change files. No edits to `packages/dreamux/src/**`, `dreamux-types`,
  `dreamux-utils`, or other runtime/channel packages; no `builtin:pi`
  promotion, SDK embedding, or auth flows.

## Delivery

- Knowledge closeout: Complete (`.agents/product/README.md`,
  `.agents/domains/current-architecture.md`,
  `.agents/domains/provider-runtime.md`,
  `.agents/domains/state-config-and-files.md`, task records, and maintenance/doc
  references updated; verified via `node .agents/scripts/check.mjs`).

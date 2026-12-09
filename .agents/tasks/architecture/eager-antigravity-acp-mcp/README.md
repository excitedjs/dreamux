# Load Dreamux MCP servers eagerly in Antigravity ACP

## Current state

- Goal: Request eager tool loading for Dreamux-injected MCP servers in Antigravity ACP sessions so cross-role schema cache overwrites on agy 1.5.26+ do not break tool discovery or calls
- State: `done`
- Requirement: [Current requirement](/.agents/tasks/architecture/eager-antigravity-acp-mcp/requirement.md)
- Final solution: [Final technical solution](/.agents/tasks/architecture/eager-antigravity-acp-mcp/technical-design/final.md)
- Verification: [Verification](/.agents/tasks/architecture/eager-antigravity-acp-mcp/verification.md)
- Solution review Issue: Not used (small single-package provider fix).
- Blockers: None.
- Next action: Await operator confirmation before committing, pushing, or opening a pull request targeting `next`.
- Related tasks:
  - `builds-on`: [Integrate Antigravity runtime](/.agents/tasks/architecture/integrate-antigravity-runtime/README.md)

## Development approval

- Status: Granted.
- Operator gate card (2026-12-10): Interactive solution-approval and development-authorization card presented the task path, root cause, Option A technical solution (`_meta.antigravity.eagerMcpServers` on `session/new` and `session/load`), implementation boundary, verification plan, and known limitations.
- Operator response (2026-12-10): Selected "批准方案并开始实现 (Recommended)" on the interactive card, authorizing `implementation` (without `git push`, PR creation, npm publish, host config changes, or daemon restart).
- Approved implementation boundary: `packages/agent-runtime/antigravity/src/acp/runtime.ts`, `packages/agent-runtime/antigravity/tests/acp-runtime.test.ts`, Rush `patch` change file for `@excitedjs/agent-runtime-antigravity`, and affected `.agents/` knowledge/task records.

## Delivery

- Pull request: Not opened (awaiting operator confirmation).
- Knowledge closeout: Complete — updated [provider-runtime.md](/.agents/domains/provider-runtime.md) and [packages/agent-runtime/antigravity/README.md](/packages/agent-runtime/antigravity/README.md); other owners recorded N/A in [verification.md](/.agents/tasks/architecture/eager-antigravity-acp-mcp/verification.md).

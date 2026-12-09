# @excitedjs/agent-runtime-antigravity

External [Dreamux](https://github.com/excitedjs/dreamux) Agent Runtime provider
for Google Antigravity CLI (`agy`). The default export is the neutral provider
factory for `npm:@excitedjs/agent-runtime-antigravity`.

One provider supports two config-selected transports:

- `tmux` (default): drives the native agy TUI in a private tmux server. It
  requires a Unix platform and tmux.
- `acp`: keeps one resident ACP v1 session over the official
  `@agentclientprotocol/sdk` client and a directly supervised agy child.

The provider requires agy 1.5.15 or later. Authentication belongs to the
operator's existing agy installation: Dreamux does not implement Antigravity
OAuth, login, account pools, or rotation.

## Configuration

```json
{
  "id": "antigravity",
  "provider": "npm:@excitedjs/agent-runtime-antigravity",
  "config": {
    "transport": "tmux",
    "bin": "agy",
    "model": null,
    "effort": null,
    "extra_args": [],
    "extra_env": {}
  }
}
```

`transport` accepts `tmux` or `acp`. `model` and `effort`, when set, accept any
non-empty string and pass through to the native CLI or ACP session options. The
provider never falls back to the other transport. Both transports launch with
`--dangerously-skip-permissions` without setting `--sandbox`, and ACP cancels
unexpected `session/request_permission` callbacks fail-fast.

Both transports use agy's default agent, not a generated custom-agent. Because
`agy` rejects skill symlinks whose resolved targets escape active workspace
roots, this provider materializes skills via `@excitedjs/dreamux-utils`'s copy
mode (`materializeSkillAddDir(..., materialization: 'copy')` and
`copySkillDirectories`). ACP receives prompt append and MCP descriptors
natively (opting Core-supplied MCP servers into eager tool loading via
`_meta.antigravity.eagerMcpServers` on `session/new` and `session/load` without
forcing external user MCP servers eager) and reuses one shared,
content-fingerprinted `<cacheDir>/antigravity/skills/<key>/.agents/skills/`
copy per `skillSources` root set through `--add-dir` (manifest v3 with
per-skill SHA-256 digests, refreshing atomically in place on content edits or
legacy symlink cache upgrades); tmux and structured-output `stream-json`
launches that inject per-runtime MCP config or role rules materialize copied
skills alongside `.agents` files under a per-runtime provider-cache directory
through `--add-dir`. These additions preserve the user's existing native
customizations and never write user skill directories. Native `disabledTools`
is not emulated or blocked.

Both transports restore Core's opaque native conversation id exactly. ACP
publishes a fresh id during start; default TUI conversations can be lazy, so a
fresh tmux runtime publishes its real id on first input before confirming native
admission. The native full transcript supplies bounded cold activity reads for
both transports and live input/completion evidence for `tmux`; `acp` settles
turns strictly from ACP v1 wire events without reading or polling live
transcripts.

The neutral `outputSchema` capability is supported for root schemas declaring
`"type": "object"` (matching `agy --json-schema` validation) without changing
`transport` configuration: when `outputSchema` is present, runtime creation
launches a resident `agy --input-format stream-json --output-format stream-json
--json-schema` session using the same provider-cache `.agents` `--add-dir`
injection as `tmux`, publishes the native conversation id, and fails loudly if
the schema root is not `"type": "object"` or a `SUCCESS` result omits
`structured_output`. No prompt-only emulation or free-form text fallback is
used.

## Boundary

This package depends on `@excitedjs/dreamux-types`,
`@excitedjs/dreamux-utils`, and the ACP SDK. It never imports Dreamux Core.
Core supplies the workspace, role identity, system instructions, MCP servers,
skill sources, state/event sinks, logs, and volatile runtime directories through
the neutral provider contracts.

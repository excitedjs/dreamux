# @excitedjs/dreamux-plugin-bootstrap

Built-in opt-in bootstrap plugin bundled with `@excitedjs/dreamux`. Enable it
by listing it in the top-level `plugins[]` of the Dreamux config:

```json
{ "plugins": ["builtin:bootstrap"] }
```

It manages Dispatcher-only profile and personal memory files in `.workspace/`
under each Dispatcher's cwd:

- `identity.md`: who the Dispatcher is when it works for this user. User-owned.
- `user.md`: who the user is. User-owned.
- `memory.md`: optional concise cross-session personal notes maintained by the
  Dispatcher (and editable by the user).

While either `identity.md` or `user.md` is missing, the Dispatcher Agent
receives a guide asking it to create them with the user; the guide is also
written to `.workspace/bootstrap.md` (plugin-owned, removed automatically once
both files exist). Once both profile files exist, the Dispatcher Agent receives
them in its launch prompt along with personal memory guidance. Whenever
`memory.md` exists and is non-empty, its contents are injected at Dispatcher
launch (including while onboarding).

TeamLeaders and TeamMates receive nothing from this plugin; TeamLeaders rely on
their runtime provider's native memory system.

The Dispatcher reads the files each time its Agent is constructed (Dispatcher
start or restart).

The package depends on `@excitedjs/dreamux-types` only, never on
`@excitedjs/dreamux`.

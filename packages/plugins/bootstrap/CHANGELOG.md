# Change Log - @excitedjs/dreamux-plugin-bootstrap

This log was last generated on Tue, 22 Dec 2026 18:15:09 GMT and should not be manually modified.

## 0.1.0
Tue, 22 Dec 2026 18:15:09 GMT

### Minor changes

- Publish and bundle @excitedjs/dreamux-plugin-bootstrap (shouldPublish: true, superseding the earlier unpublished decision by operator ruling), scope builtin:bootstrap strictly to the Dispatcher (removing TeamLeader leaderLaunch injection so TeamLeaders rely on their provider's native memory and no longer inherit .workspace/identity.md or .workspace/user.md), and add optional Dispatcher-owned .workspace/memory.md personal Markdown notes injected at Dispatcher launch whenever non-empty without requiring it during onboarding.
- Initial release: the built-in bootstrap plugin. It injects `.workspace/identity.md` and `user.md` from the Dispatcher cwd into the Dispatcher and TeamLeader launch prompts, and guides the Dispatcher to create them while either is missing.


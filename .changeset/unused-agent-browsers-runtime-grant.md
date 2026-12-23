---
"@opengeni/db": minor
"@opengeni/worker-bundle": patch
---

The optional clean-up of agents' unused browsers (`OPENGENI_BROWSER_CLEANUP_ENABLED`, still off by default) can now remove them: migration 2176 grants the runtime the list it needs. Only browsers created after that migration can be removed, because a person's use was not recorded everywhere before. `unusedAgentBrowserCleanupAvailable` is gone from `@opengeni/db`; it only told whether that grant existed.

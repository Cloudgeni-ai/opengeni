---
"@opengeni/worker-bundle": patch
"@opengeni/runtime": patch
---

When a turn could not remove its credential files from the sandbox, the chat's next turn now removes them before it runs setup or commands there, also when that turn has no credentials of its own. Files that a running background command of the chat may still use stay until it ends.

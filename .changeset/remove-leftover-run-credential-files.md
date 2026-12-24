---
"@opengeni/worker-bundle": patch
"@opengeni/runtime": patch
---

When a turn could not remove its credential files from the sandbox, the chat's next turn now removes them before it runs setup or commands there, also when that turn has no credentials of its own. While a background command of the chat still runs there, only the files it may be reading stay. If the sandbox refuses to remove the files, the turn stops with a clear message instead of running commands next to them.

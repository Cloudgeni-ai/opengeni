---
"@opengeni/worker-bundle": patch
"@opengeni/runtime": patch
---

When a turn could not remove its credential files from the sandbox, the chat's next turn now removes them before it runs setup or commands there, also when that turn has no credentials of its own. While a background command of the chat still runs there, only the files it may be reading stay. If the check or the removal keeps failing, nothing is run in the sandbox and the person sees a clear message.

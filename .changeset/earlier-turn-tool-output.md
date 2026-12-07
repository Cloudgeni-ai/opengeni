---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/config": minor
"@opengeni/db": minor
"@opengeni/worker-bundle": minor
---

Workspaces can make long, reused chats cheaper with the new `earlierTurnToolOutput` workspace setting. With `"clear"`, the model's copy of a chat replaces larger text outputs of earlier turns' tool calls (file reads, diffs, API listings) with a short note saying how to read them again with `tool_result_read`, or to run the tool again for the current state. The current and the previous turn always keep their outputs, and so do Skill and tool-search results. Older outputs are cleared only at a turn that starts after an idle gap, when the prompt cache has likely expired, or once more than about 120 KB of them piles up, so turns that follow closely keep reading the cache. Stored history never changes. The default stays `"keep"` (deployment default `OPENGENI_EARLIER_TURN_TOOL_OUTPUT`), so nothing changes for anyone who does not opt in.

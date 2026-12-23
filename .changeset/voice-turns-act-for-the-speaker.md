---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/db": patch
---

Work a person asks for in a live voice call now acts for them, like a message they type: a chat with full access keeps it, and app actions run or ask for confirmation as usual. Before, every turn from a call was refused as if nobody signed in had sent it. This also covers what is handed to the agent when a call ends. When only the current turn can't use a session's full access, the session tools now say so instead of saying that full access has ended.

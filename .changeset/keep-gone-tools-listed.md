---
"@opengeni/runtime": minor
---

A tool that becomes unavailable in the middle of a chat no longer costs the prompt cache. Its definition stays in the request, unchanged and in its place, until the chat's next prompt epoch (a compaction or a model switch), and a call to it answers the model that the tool is not available right now, without reaching any server. Before, a server that stopped answering, a detached machine or a disconnected connector changed the tool list and the whole conversation was written to the cache again, and once more when the tool came back. An agent without progressive tool search also gets an error result when it calls a tool that does not exist, where the run used to fail.

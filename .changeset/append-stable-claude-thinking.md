---
"@opengeni/runtime": patch
---

Claude requests send earlier signed thinking the same way on every later request, so a new message (a person's next turn, a machine continuation or a compaction checkpoint) only appends to the cached prefix. Before, whether earlier thinking issued under another system prompt was sent depended on where the latest turn started: the reply in progress kept it, and the next turn left it out, rewriting the conversation from that block on at full cache-write cost. On Claude's own API, that thinking now stays native and Claude's `drop_block` drops it itself; elsewhere it is left out from the start. Thinking from another model or account is left out wherever it sits, instead of being refused once and retried.

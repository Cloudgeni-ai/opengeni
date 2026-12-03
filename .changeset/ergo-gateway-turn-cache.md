---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Amazon Ergo through Vercel AI Gateway keeps its prompt cache from one turn to the next. Bedrock, which serves it, moved the operational notice Opengeni adds after each new message to the top of the prompt, so the first request of every turn read nothing from the cache and paid to write the whole conversation again. That notice, and a tool declaration, now reach Ergo in place as labelled machine-origin user messages. Agent instructions edits, workspace governance and other system or developer messages keep their role. Stored history is unchanged; a chat already running on Ergo misses the cache once.

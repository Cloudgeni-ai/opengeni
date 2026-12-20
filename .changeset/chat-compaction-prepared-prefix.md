---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Portable compaction on Chat Completions routes, including Gemini through Antigravity, now summarizes on the same prepared request as the chat's ordinary requests: the same system instruction, tool declarations, settings and history, with the checkpoint prompt and a text-only instruction appended. The checkpoint reads the prompt cache the chat already warmed instead of re-reading the whole conversation uncached. A checkpoint inside a turn stores the same history as before. An idle or `/compact` checkpoint on these routes now prepares the agent first, as on Responses and Claude, so it stores the same form they do: the turn's current context items stay ahead of the summary.

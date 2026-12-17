---
"@opengeni/runtime": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

Automatic context compaction now runs only when it can shrink the request. When the part of a request compaction cannot shrink (instructions, tool schemas, kept messages, the current turn) was already above a model's automatic limit, the worker used to compact after every model step, replacing the model's newest tool results with a summary each time, until a repeated checkpoint failed the turn with `context_compaction_failed`. An automatic checkpoint now waits until the history since the previous checkpoint is at least the summary budget (20,000 tokens on ordinary windows); one that cannot shrink the request no longer fails a turn whose request still fits the model's real window. An idle checkpoint request with too little new history is skipped with the new `too_little_new_history` reason. Overflow, request-size, stored-size and image triggers and `/compact` are unchanged.

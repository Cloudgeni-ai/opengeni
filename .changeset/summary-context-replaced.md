---
"@opengeni/contracts": patch
"@opengeni/runtime": patch
---

Prompt-cache diagnostics record a digest of the latest compaction summary in each request, and a warm miss whose summary appeared or changed since the previous call is classified `context_replaced` instead of `history_rewritten`. A compaction that keeps the restored context items ahead of its summary, and most of the prompt's length, no longer counts as a prefix defect.

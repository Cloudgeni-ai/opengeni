---
"@opengeni/contracts": patch
"@opengeni/db": patch
---

Prompt-cache diagnostics have a new warm-miss class, `shared_prefix_only`. It takes misses out of `unexplained` that read part of the prompt from cache, but no more than the session's first call of the same model read. That first call could only read cache other requests wrote, so such a miss reached a cache that held the prefix the session shares with them (tools, system prompt and any common leading items) but none of its own history. This is what happens when many sessions share one cache-routing key and the provider spreads them over its cache. The miss records `sharedPrefixTokens`, and the warm-miss metrics count it under the new class. Requests and their cache keys are unchanged.

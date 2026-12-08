---
"@opengeni/db": patch
"@opengeni/network": patch
"@opengeni/worker-bundle": patch
---

A pooled database connection no longer keeps alive the async context of the query that opened it or last used it. On Bun, a socket's handlers and a timer's callback capture the async context active when they are created. A connection opened or re-armed inside an agent turn therefore pinned that turn's whole per-turn state (model request bodies, tool results, the model-context snapshot cache) until the connection retired, up to the pool's maximum lifetime. Under session churn this showed up as a turns worker whose post-GC heap and external memory kept rising. Connections now open their sockets and arm their idle, lifetime and reconnect timers outside the caller's context; query results still resume in the caller's context.

`undiciFetch` and the pinned request adapter likewise dispatch outside the caller's context, so a keep-alive socket pooled by Undici's global dispatcher no longer pins the caller that opened it.

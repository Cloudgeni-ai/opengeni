---
"@opengeni/db": patch
---

Tool catalog entries are stored once per workspace instead of once per session: a session's catalog rows name the workspace's shared values (migration 1951), and only values the workspace does not hold yet are written. Migration 1953 grants the runtime the workspace content collector, so the session storage pass deletes shared values no session names any more. Catalogs read back exactly as before; existing per-session copies stay until their sessions are archived.

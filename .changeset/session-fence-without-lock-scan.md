---
"@opengeni/db": patch
---

Writing a session, turn, sandbox lease holder or pending tool call no longer searches every lock on the database server to confirm the workspace fence, so these writes cost much less on servers with many connections.

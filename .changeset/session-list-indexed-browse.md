---
"@opengeni/db": patch
---

Read ordinary active session pages in event-cursor index order, instead of scanning and sorting the workspace before returning the newest sessions. The result, pagination, and authorization are unchanged.

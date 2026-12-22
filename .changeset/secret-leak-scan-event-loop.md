---
"@opengeni/runtime": patch
"@opengeni/observability": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

Checking a large `git commit` or `git push` for saved secret values no longer freezes every chat on the same server: the check is many times faster and other work continues while it runs. When something does hold a server up for more than two seconds, the log says which step it was.

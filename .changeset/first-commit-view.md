---
"@opengeni/runtime": patch
---

Viewing a repository's first commit now shows its files as added. Before, it failed with a 503 "temporarily unavailable" error. The oldest commit in a shallow clone, whose parent was not downloaded, now returns a 409 that says to fetch more history instead of the same 503.

---
"@opengeni/runtime": patch
---

A repository a person approves attaching with `github_repository_attach` is cloned into the turn's sandbox with working Git credentials right away, so `git push` works in the same turn. Where that isn't possible (a Connected Machine), it is available from the next turn as before.

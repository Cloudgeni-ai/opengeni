---
"@opengeni/core": patch
"@opengeni/runtime": patch
---

A follow-up from someone who can't use the chat's personal GitHub repository no longer fails with a server error: the message runs, and only Git for that repository stops. A chat an agent starts in such a turn, without choosing repositories, starts the same way. A message or chat that itself adds a personal repository its sender can't use is refused with a clear 422, and so is a schedule that would run with one. In a managed sandbox, `gh` now uses the access of the attached repository a command names (`-R`, `--repo`, a URL or `GH_REPO`) instead of the folder it runs in.

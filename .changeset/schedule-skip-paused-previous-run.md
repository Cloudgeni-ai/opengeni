---
"@opengeni/api-router": patch
"@opengeni/db": patch
"@opengeni/react": patch
"@opengeni/worker-bundle": patch
---

A new-chat-per-run schedule that skips overlapping runs now says so when the previous run's chat is paused with that run unfinished. Such a fire still skips, but records `scheduled_previous_run_paused` instead of `scheduled_session_not_idle`, and the owner is told once, at once, in the paused chat ("resume that chat or stop its run"), instead of a misleading "still busy" notice after a streak. The notice is withdrawn when a later run succeeds.

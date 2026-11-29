---
"@opengeni/worker-bundle": patch
---

Sessions waiting for provider capacity no longer slow down every other session. A waiting session used to keep one long workflow run for days, adding history at every check, and when many waiters woke together (a shared reset time or one capacity change) the control worker had to replay each of those long histories before it could do anything else, so prompts, dictation and other session work queued behind it for up to minutes. A waiting session now starts a fresh, short run before each sleep, so a wake replays only a few events. Nothing is lost at the boundary: the wait and any pending wake are stored in the database. Sessions recorded before this change keep their existing runs until their next check.

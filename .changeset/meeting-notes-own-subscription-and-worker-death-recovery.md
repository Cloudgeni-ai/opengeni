---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

An Only me meeting's built-in notes can now run on the meeting owner's own connected Codex or Claude subscription, exactly as the owner's own message in that chat could: the notes chat picks its model as the owner would, and its first turn freezes the owner's personal authority (migration 1722 adds a narrow acceptance proof for the meeting-summary service's Only me chat of its own owner). Notes no longer wait forever when the workspace's shared accounts are used up. Shared meetings' notes still use only shared accounts, and nobody else's account is ever used.

A chat whose worker died (heartbeat timeout, `lease_lost_recoverable`) while a sandbox request was still open no longer stays "recovering" forever: the quiescence-receipt wake repair now also finds worker-death closures, the reconciliation settles the dead worker's request and writes the attempt's receipt, and the turn resumes, or a paused chat parks idle for Resume. A worker loss resumes its turn only within 15 minutes of the loss (`WORKER_LOSS_RESUME_WINDOW_MS`); an older one, such as a chat stranded before this release, is not run again but stops as failed with the reason "Stopped: its worker was lost… Send a message to continue." (code `worker_lost`).

The Models settings' Voice section now says its models are only used in voice chat.

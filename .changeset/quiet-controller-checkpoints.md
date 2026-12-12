---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

Warm Modal sandboxes using tar can checkpoint while a browser or computer session stays attached, including between turns. The checkpoint is a recovery point, never a complete final save. A download can still be partial. Commands, viewers and direct writes continue to block tar capture, and the final save still requires an exclusive claim.

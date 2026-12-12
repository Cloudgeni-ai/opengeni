---
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Warm Modal sandboxes using tar can checkpoint while a browser or computer session stays attached, including between turns. The checkpoint is a recovery point, never a complete final save. A download can still be partial. Commands, viewers and direct writes continue to block tar capture, and the final save still requires an exclusive claim.

Workers share one live tar transfer. Ordinary unpublished reads yield to new work, and unchanged archives are verified again rather than uploaded twice. Large transfers still writing bytes no longer trigger worker shutdown just because five minutes elapsed.

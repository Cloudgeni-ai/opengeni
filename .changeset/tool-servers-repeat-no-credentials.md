---
"@opengeni/runtime": patch
"@opengeni/vaults": patch
"@opengeni/worker-bundle": patch
---

When a tool server's answer repeats a credential it was sent, that credential is removed before the answer is stored or shown. A failed turn keeps at most 4 KiB of a tool server's text.

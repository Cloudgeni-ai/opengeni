---
"@opengeni/core": patch
---

A terminal command on the local backend that takes longer than a moment returns its result. The API compared the stored backend name (`local`) with the SDK's (`unix_local`), so it never recorded that the command had ended and the request hung.

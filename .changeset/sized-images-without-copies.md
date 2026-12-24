---
"@opengeni/runtime": patch
---

A turn worker no longer keeps a copy of up to 64 MB of images that already fit the model's limits. Images it had to resize are still kept, and requests are unchanged.

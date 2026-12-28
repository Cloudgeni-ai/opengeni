---
"@opengeni/worker-bundle": patch
"@opengeni/api-router": patch
---

Requests to Claude with large page scans start sooner. When a picture is far too large for Claude, the worker now encodes its smaller versions at the same time instead of one after another. Claude gets exactly the same picture as before.

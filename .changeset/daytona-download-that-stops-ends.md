---
"@opengeni/runtime": patch
"@opengeni/network": patch
"@opengeni/storage": patch
---

A file download from a Daytona sandbox that stops receiving data now ends with an error after about a minute, instead of waiting with no limit. Slow downloads that keep moving still finish.

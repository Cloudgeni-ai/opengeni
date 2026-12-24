---
"@opengeni/tool-gateway": patch
"@opengeni/runtime": patch
---

Running turns in one worker now share their tool definitions instead of each keeping its own copy, so a turn with hundreds of tools needs a few megabytes less memory. What the model sees is unchanged. `@opengeni/tool-gateway` exports `sharedJson`, `sharedJsonFrom` and `isSharedJson`. The JSON Schemas of the interaction tools are now frozen and shared too.

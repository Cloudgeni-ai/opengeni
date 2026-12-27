---
"@opengeni/api-router": patch
"@opengeni/contracts": minor
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/sdk": minor
---

Replacing the connection of a live-voice call no longer costs extra minutes: time in which two connections of the same call overlap counts once, for credits and for usage allowances. What the provider bills for every connection is recorded separately. The SDK can release a replacement connection it drops with `releaseSessionRealtimeConnection`.

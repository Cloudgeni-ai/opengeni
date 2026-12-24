---
"@opengeni/runtime": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

Running turns in one worker now share their system text and the tool list they send instead of each keeping four copies, so a turn needs a few hundred kilobytes less memory. What the model receives is unchanged.

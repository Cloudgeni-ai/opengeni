---
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
"@opengeni/api-router": patch
"@opengeni/react": patch
---

A meeting's transcript can be made again while one is still being made, for example with a faster model. The version in progress fails as "superseded" (a `recording.transcript.failed` event with that code), its worker stops within seconds, aborting its provider requests and word alignment, and it can no longer save or be charged. When nobody chose a meeting model and the deployment's default can't run, a usable model that times its own words now comes before a text-only one such as a ChatGPT subscription, whose words Opengeni places on the worker's CPU at about half the audio's length.

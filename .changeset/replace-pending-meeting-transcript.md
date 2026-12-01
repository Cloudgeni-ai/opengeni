---
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
"@opengeni/api-router": patch
"@opengeni/react": patch
---

The meeting's owner, or whoever asked for the transcript in progress, can transcribe it again with another model, for example a faster one. The version in progress fails as "superseded" (a `recording.transcript.failed` event with that code), its worker stops within seconds, aborting its provider requests and word alignment, and it can no longer save or be charged. Other members still get `transcript_pending`, as does a replace that arrives while the version is being charged and saved, so a charged transcript is always kept. When nobody chose a meeting model and the deployment's default can't run, a usable model that times its own words now comes before a text-only one such as a ChatGPT subscription when both are paid the same way, so nobody moves onto credits; Opengeni places a text-only model's words on the worker's CPU, at about half the audio's length.

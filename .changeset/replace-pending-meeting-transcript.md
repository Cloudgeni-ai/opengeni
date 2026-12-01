---
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
"@opengeni/api-router": patch
"@opengeni/react": patch
---

The meeting's owner, or whoever asked for the transcript in progress, can transcribe it again with another model, for example a faster one. The version in progress fails as "superseded" (a `recording.transcript.failed` event with that code), its worker stops within seconds, aborting its provider requests and word alignment, and it can no longer save or be charged. Other members still get `transcript_pending`, as does a replace once the version is being charged and saved (marked in the new `finishing_at` column, migration 1705), so a charged transcript is always kept. When nobody chose a meeting model and the deployment's default can't run, a usable model that times its own words now comes before a text-only one such as a ChatGPT subscription when both are paid the same way (by the deployment, or by the workspace), so nobody moves onto credits; a workspace with both a ChatGPT subscription and its own ElevenLabs key now uses the key, billed by ElevenLabs. Opengeni places a text-only model's words on the worker's CPU, at about half the audio's length.

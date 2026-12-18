---
"@opengeni/api-router": patch
"@opengeni/db": patch
"@opengeni/react": patch
"@opengeni/react-native": patch
---

A meeting whose audio was deleted no longer offers "Transcribe again", which can't work without the audio. The web meeting page hides it from the menu, the transcript panel and the retry buttons on a failed transcript, and the phone's meeting screen leaves it out of its actions. Asking for a new transcript of such a meeting through `POST /v1/workspaces/:workspaceId/recordings/:recordingId/transcripts` now answers `409` `audio_deleted` ("This meeting's audio was deleted, so it can't be transcribed again.") before choosing a model or checking credits, so another model or an empty balance no longer gives a different, misleading error.

---
"@opengeni/xai-subscription": patch
"@opengeni/core": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

When xAI raises its minimum Grok client version, SuperGrok sign-in, token refresh, images, videos, transcription and voice calls recover as model requests already did: they learn the required version from the refusal and send the request once more. A refusal that persists is reported as an outdated client, never as an account that must be connected again.

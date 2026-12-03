---
"@opengeni/config": patch
"@opengeni/worker-bundle": patch
---

The release workflows publish the pinned recording speaker models to ghcr as one OCI artifact, addressed by digest (`ghcr.io/cloudgeni-ai/opengeni-speaker-models@sha256:9d8f699f…`). A control worker whose image has no baked copy fetches it in the background at startup, checks every file against its pinned sha256 and size, and moves the complete copy into place in one rename; failures retry with jittered exponential backoff and never stop the worker, and recordings run without our speaker models until the copy is ready. The baked copy is still shipped and always preferred, and turn workers never fetch. New settings: `OPENGENI_RECORDING_SPEAKER_MODELS_ARTIFACT` (defaults to the pinned digest; `none` turns fetching off) and `OPENGENI_RECORDING_SPEAKER_MODELS_CACHE_DIR`.

---
"@opengeni/core": patch
"@opengeni/worker-bundle": patch
---

Long meetings finish transcribing. A meeting track whose speakers don't come from the model is now sent in pieces of at most 20 minutes, cut in the middle of a pause near each limit, so a two-hour microphone track is no longer one request near the model's two-hour maximum. Speech provider requests (meetings and voice input) pass Bun's `timeout: false`, so Bun's own five-minute idle timeout no longer cuts a slow answer off and reports it as a network failure; the request's own timeout decides and reports `timeout`. A piece that still times out after its provider's retries fails the version as `provider_timeout` at once instead of being retried by the job for hours.

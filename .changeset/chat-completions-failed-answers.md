---
"@opengeni/runtime": patch
"@opengeni/api-router": patch
---

The Chat Completions API now returns an error when the model provider's answer says it failed or was aborted, instead of an answer with `finish_reason: "stop"`. A failure after streamed text arrives as an `error` event. Usage the provider reported is still billed as before.

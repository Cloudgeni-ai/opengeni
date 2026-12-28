---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

When OpenRouter answers that no provider serves the chosen model, the chat now says so and suggests choosing another model, instead of "The session stopped unexpectedly." or the provider's bare "404 Provider returned error". The `error` text of that `turn.failed` event is now this sentence; the provider's own text moves to `detail`.

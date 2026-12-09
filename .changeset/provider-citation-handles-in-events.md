---
"@opengeni/contracts": minor
"@opengeni/db": patch
"@opengeni/api-router": patch
---

Session events carry assistant answers without the private-use web-search citation handles (U+E200 `cite` ... U+E201) that Codex and ChatGPT-subscription models can emit with no annotations to resolve them. Completed message text and `turn.completed` output and reply are cleaned where events are written, and streamed message deltas are cleaned in the worker even when a handle is split across fragments, so `GET /v1/sessions/:id/events`, live subscriptions, published app viewers and integrations read clean text. Model history keeps the provider's exact bytes, so prompt caching and Responses WebSocket continuation are unaffected. `@opengeni/contracts/provider-citation-handles` adds `withoutProviderCitationHandlesInEventPayload`, `ProviderCitationHandleStream` and `ProviderCitationHandleDeltaFilter`; integrators can keep using `withoutProviderCitationHandles` for events stored by earlier releases.

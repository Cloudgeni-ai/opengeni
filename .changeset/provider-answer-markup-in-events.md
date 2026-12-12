---
"@opengeni/contracts": minor
"@opengeni/db": patch
"@opengeni/api-router": patch
---

Session events carry assistant answers without the private-use web-search citation handles (U+E200 `cite` ... U+E201, or an unclosed one that a space or line break ends) that Codex and ChatGPT-subscription models can emit with no annotations to resolve them, and without the tracking hosted web search adds to the links it returns (`utm_source=openai` or a ChatGPT value, with its `_t_q`); every other part of a link stays byte for byte. Completed message text and `turn.completed` output and reply are cleaned where events are written, and streamed message deltas are cleaned in the worker even when a handle or a link is split across fragments, so `GET /v1/sessions/:id/events`, live subscriptions, published app viewers and integrations read clean text. Model history keeps the provider's exact bytes, so prompt caching and Responses WebSocket continuation are unaffected. The new `@opengeni/contracts/provider-answer-text` exports `withoutProviderAnswerMarkup`, `withoutProviderAnswerMarkupInEventPayload`, `ProviderAnswerMarkupStream` and `ProviderAnswerMarkupDeltaFilter`; `provider-citation-handles` adds `ProviderCitationHandleStream` and `citation-urls` adds `ProviderTrackingStream`. Integrators can use `withoutProviderAnswerMarkup` for events stored by earlier releases.

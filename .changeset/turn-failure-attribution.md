---
"@opengeni/worker-bundle": patch
"@opengeni/observability": patch
"@opengeni/react": patch
---

A failed turn's recorded `failureOrigin` now uses the same attribution as the turns metric, so a turn that failed because the customer's own MCP server could not connect is recorded as `customer_tool_server` on `turn.failed` and in analytics, not `platform`. Both read one function, so they cannot differ again.

A model stream that fails after the provider started answering (HTTP 200, first event read, no terminal response), and that nothing more specific classifies, now fails the turn with the additive code `provider_stream_failed`. The record keeps authored copy ("The model provider ended its response with an error.") with the provider's own text as `detail`, plus the provider's `providerErrorCode` and `providerErrorType` when they are short identifiers. It stays non-retryable, as it was without a code. On a provider the customer connects and pays for, its `failureOrigin` is `customer_provider`; on a deployment-paid provider it stays `platform`. Clients that do not know the code show the recorded copy with the provider's text behind Details; the web app also classifies that provider text as it did before.

The worker logs one content-free warning, "model stream failed after first byte", for such a failure: the attempt's correlation key, provider, provider kind, model, timings, the recorded failure code, the error class, the provider's error code and type, and its HTTP status when present. Never the message, the request or a raw identifier.

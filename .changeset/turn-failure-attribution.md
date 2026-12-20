---
"@opengeni/worker-bundle": patch
"@opengeni/observability": patch
"@opengeni/react": patch
"@opengeni/runtime": patch
"@opengeni/db": patch
---

A failed turn's recorded `failureOrigin` now uses the same attribution as the turns metric, so a turn that failed because the customer's own MCP server could not connect is recorded as `customer_tool_server` on `turn.failed`, not `platform`. Both read one value, computed once, so they cannot differ again. The managed analytics failure export (`host_export_claim_failure_sidecars`, migration 2055) exports `customer_tool_server` too; before, only the four older values passed.

A model stream that fails after the provider started answering (HTTP 200, an event other than the start marker, no terminal response), and that nothing more specific classifies, now fails the turn with the additive code `provider_stream_failed`. In practice this is an in-stream error the OpenAI SDK raises (Chat Completions routes such as OpenAI-compatible endpoints, and the Codex and xAI Responses routes); Claude's `event: error` and Responses terminal failures already have their own codes, which they keep, and for them only the new log applies. The runtime marks such an error where the provider model's own stream rejects (`observeProviderStream`), and only when it is the provider's own error and carries no HTTP error status (a status means a fresh request failed, not the stream that was answering). An error in our adapters or in our handling of its events, and an aborted request, are never marked. The record keeps authored copy ("The model provider ended its response with an error.") with the provider's own text as `detail`, plus the provider's `providerErrorCode` and `providerErrorType` when they are short identifiers. It stays non-retryable, as it was without a code. On a provider the customer connects and pays for, its `failureOrigin` is `customer_provider`; on a deployment-paid provider it stays `platform`. An error the provider labels a rejected request (for example `invalid_request_error`, or a bare `400`) keeps its uncoded platform record. Clients that do not know the code show the recorded copy with the provider's text behind Details; the web app also classifies that provider text as it did before.

SDK users: for such a failure `OpenGeniChatError.code` is now `provider_stream_failed` (was `turn_failed`) and its `message` is the authored copy; the provider's own text is in `error.event.payload.detail`.

The worker logs one content-free warning, "model stream failed after first byte", for such a failure: the attempt's correlation key, the provider and model labels other worker logs already carry, the provider kind, timings, the recorded failure code, the error class, the provider's error code and type, and its HTTP status when present. Never the message or the request. A Stop, Pause or worker shutdown while the provider is answering is not logged.

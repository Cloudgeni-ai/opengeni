---
"@opengeni/config": minor
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": minor
"@opengeni/react-native": minor
---

GPT-Live calls on the OpenAI API's default host start faster: when the caller opens or hovers the call, the connection is prepared in advance (OpenAI Instant Connect), so pressing Start applies a ready answer instead of waiting for a new negotiation, and the events data channel is pre-negotiated. Billing still starts only when the call starts. Routes without these (the EU host, Azure, the Codex subscription) start as before. The voice catalog reports `capabilities.instantConnect` and `capabilities.preNegotiatedDataChannel`; the SDK adds `prepareSessionRealtimeWebrtcConnection` and `instantConnect` and `preNegotiatedDataChannel` controller options. Deployments can list GPT-Live models for EU residency with `OPENGENI_GPT_LIVE_RESIDENCY_JSON` without a release.

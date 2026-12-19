---
"@opengeni/config": minor
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": minor
"@opengeni/react-native": minor
---

GPT-Live calls on the OpenAI API's default host start faster: while a chat with such a voice is on screen, its call connection is kept prepared in advance (OpenAI Instant Connect): refreshed as the conversation or voice settings change and released while the page or app is in the background, so pressing Start applies a ready answer instead of waiting for a new negotiation, and the events data channel is pre-negotiated. The microphone is still asked for only at Start, billing still starts only when the call starts, and the server limits preparations per caller. On React Native, `SessionComposer` prepares the call its `call.sessionId` names through `NativeAgentCallProvider` (`prepareCall`; with `beforeCall`, only when the host passes `prepareCalls`). Routes without these (the EU host, Azure, the Codex subscription) start as before. The voice catalog reports `capabilities.instantConnect` and `capabilities.preNegotiatedDataChannel`; the SDK adds `prepareSessionRealtimeWebrtcConnection` and `instantConnect` and `preNegotiatedDataChannel` controller options plus `refreshPreparation()` and `releasePreparation()`. Deployments can list GPT-Live models for EU residency with `OPENGENI_GPT_LIVE_RESIDENCY_JSON` without a release.

---
"@opengeni/xai-subscription": patch
---

A SuperGrok response that keeps sending only status events (such as `response.in_progress` or `ping`) after the model stops making progress now fails within 10 minutes as a `progress_stream` timeout, and the turn recovers, instead of running until the SDK's outer deadline. Status-only events still keep the 5-minute silence bound alive but no longer count as progress; reasoning, output and tool-call events do. Classification is the shared `@opengeni/network/stream-progress` scanner the Codex and OpenAI-compatible transports use.

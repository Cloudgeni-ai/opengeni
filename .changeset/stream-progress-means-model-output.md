---
"@opengeni/network": patch
"@opengeni/codex": patch
"@opengeni/runtime": patch
"@opengeni/observability": patch
"@opengeni/worker-bundle": patch
---

A model response stream now counts as progressing only when an event carries model output: a content delta (text, reasoning, tool-call arguments), a finished output item, a partial image, the end of the response, or untyped data such as a chat-completion chunk. Status, structural (`response.output_item.added`, part added or done) and unknown event types keep only the silence bound alive. Before, every event except seven keepalive names counted as progress, so a wedged Codex WebSocket response that kept sending such events ran until the 30-minute whole-request deadline instead of failing after the 10-minute progress bound. Codex HTTP SSE still keeps only the silence bound. Every stream timeout now records what the stream sent (event and progress counts, the latest event type, and the time since progress), and the worker logs each failed or timed-out model request (`model request did not complete`) under the attempt's hashed `correlationId`, with reviewed public fields for the timeout class, transport and stream counts.

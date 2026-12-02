---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

A Claude response whose stop reason disagrees with its content no longer fails the turn. A complete tool call that arrives with `end_turn` (or `stop_sequence`) runs like any other tool call, and a `tool_use` stop without a call is an ordinary reply; the response is marked `stopReasonMismatch`. A tool call under an output-limit or pause stop is still refused, and that failure now records the response's stop reason and block types (never content) as its detail, with the request ID.

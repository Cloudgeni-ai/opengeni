---
"@opengeni/runtime": minor
---

Turns now run on an agent loop in this package instead of a patched copy of the one in `@openai/agents`. Model requests, events and stored history are unchanged. `runAgentStream` returns our own `StreamedRunResult`: it still has `toStream()`, `completed`, `history`, `interruptions`, `finalOutput`, `error`, `cancelled` and `state.usage`, but not the SDK's `newItems`, `rawResponses`, `lastAgent`, `toTextStream()` or a run state that can be saved.

---
"@opengeni/db": patch
"@opengeni/runtime": minor
---

Turns now run on an agent loop in this package instead of a patched copy of the one in `@openai/agents`. Model requests are unchanged, and so are events and stored history, with these exceptions:

- When parallel calls run, each result is saved and shown as its call ends, not when all of them have ended. Stopping a turn no longer turns a finished call into one with an unknown outcome. After a stop, the results are stored in the order of the calls, as after any other response, not in the order they came.
- The history of a stopped run no longer calls a cut-off call "aborted", since it may have taken effect. It leaves out that response, whose finished results come as events.
- Everything received from the model before a provider failure now reaches the reader. Before, what it hadn't read yet could be lost.
- When the model calls `interaction_request_human` with arguments that aren't valid JSON, it now reads that nothing was requested and why.

`runAgentStream` returns our own `StreamedRunResult`: it still has `toStream()`, `completed`, `history`, `interruptions`, `finalOutput`, `error`, `cancelled` and `state.usage`, but not the SDK's `newItems`, `rawResponses`, `lastAgent`, `toTextStream()` or a run state that can be saved. The model wrappers no longer have `getRetryAdvice()`, which nothing asked for.

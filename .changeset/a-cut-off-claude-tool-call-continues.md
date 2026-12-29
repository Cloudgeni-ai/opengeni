---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

A Claude answer that is cut off while it writes a tool call no longer fails the turn. The unfinished call never runs: Claude is told so and asked to do the work in smaller parts, and after three cut-offs within ten steps the turn ends with a message that says what to do. This also covers an answer that reaches its output limit inside a tool call. An answer that ends unfinished without such a call is tried again like a lost connection. A failure that remains now records the stop reason, which parts were finished and Claude's request ID, never what the answer said.

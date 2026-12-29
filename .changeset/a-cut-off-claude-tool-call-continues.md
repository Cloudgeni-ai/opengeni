---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

A Claude answer that is cut off while it writes a tool call no longer fails the turn. None of that answer's tool calls run and it is not charged: Claude is told so and makes them again with less in each answer. After three cut-offs within ten steps the turn ends with a message that says what to do. This also covers an answer with tool calls that reaches its output limit. An answer that ends unfinished without an open call is tried again like a lost connection. A failure that remains now records the stop reason, which parts were finished and Claude's request ID, never what the answer said.

---
"@opengeni/runtime": patch
"@opengeni/network": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

Turns start faster. An OpenAI or Azure OpenAI turn now opens its model WebSocket while the rest of the turn is prepared, so the first model request no longer waits for its own handshake; nothing is sent to the provider until the real request, and a skipped warm-up is logged with its reason. Saving a turn's tool catalog no longer reads every entry back from the database and re-verifies it when the row was just inserted. The Console opened directly no longer downloads the chat's code, and the production web bundle budget is now checked in CI.

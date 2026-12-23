---
"@opengeni/api-router": patch
"@opengeni/db": patch
---

An agent that reuses an idempotency key from an earlier turn in `wait_for_input` now gets a new wait. Before, the tool returned the earlier turn's receipt and said the session was waiting although nothing was registered, so the deadline never woke it and an active goal continued at once.

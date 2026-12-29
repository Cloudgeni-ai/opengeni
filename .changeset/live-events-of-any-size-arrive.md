---
"@opengeni/contracts": patch
"@opengeni/events": patch
"@opengeni/observability": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

A shortened event whose size could not be stated exactly no longer fails: it is now delivered live, and `truncation.omittedBytes` is `null` for it. Live events that were already shortened are no longer shortened a second time on arrival. Live session and workspace-control messages a NATS subscription cannot deliver are counted in `opengeni_nats_subscription_messages_dropped_total{kind,reason}`, and the warning names the same two values.

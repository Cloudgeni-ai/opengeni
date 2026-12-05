---
"@opengeni/api-router": patch
---

One sandbox can no longer end its whole host's link to the compute gateway. The gateway now applies each session's frames as they arrive instead of queueing every frame behind any open or close in flight, lets opens and closes take turns across sandboxes (at most 4 waiting opens per sandbox), and gives each session a bounded, byte-fair share of what waits to be sent to a slow host (per session, per link and per gateway). A session's subscriptions to one subject share one NATS subscription, and a session holds at most 16 wildcard or queue-group subscriptions, so one publish cannot be multiplied through the gateway's shared NATS connection. A session that floods frames while opening, or whose messages outgrow its share, is ended `lost` and opened again by its host, after a growing cool-down if it repeats; the link and every other sandbox's in-flight requests are unaffected. The link protocol is unchanged.

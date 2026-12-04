---
"@opengeni/api-router": patch
---

One sandbox can no longer end its whole host's link to the compute gateway. The gateway now applies each session's frames as they arrive instead of queueing every frame behind any open or close in flight, lets opens and closes take turns across sandboxes (at most 4 waiting opens per sandbox), and gives each session a bounded share of what waits to be sent to a slow host. A session that floods frames while opening, or whose messages outgrow its share (for example one large publish fanned out to many subscriptions), is ended `lost` and opened again by its host; the link and every other sandbox's in-flight requests are unaffected. The link protocol is unchanged.

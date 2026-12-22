---
"@opengeni/events": patch
---

The NATS event bus now also tells its subscribers to catch up when the server it is connected to loses or regains a route to another server in its cluster, not only after its own reconnect: core NATS drops messages across a broken route without disconnecting anyone. Open session and workspace streams replay from Postgres, machine op streams re-attach and pending control requests are resent, as after a reconnect. Each catch-up counts in `opengeni_nats_recoveries_total` by `cause`. An `error` status such as one subscription's permissions violation no longer marks the connection as down, and the bus reports how long it has been disconnected (`disconnectedForMs`). The optional `deploy/stacks/official-nats.ha.values.yaml` overlay runs NATS as three servers; the default stays one.

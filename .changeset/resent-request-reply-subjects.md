---
"@opengeni/events": patch
---

A Connected Machine control request resent when its machine reconnects now gives each copy its own reply subject. Machine agents answer each request delivered to them once, and NATS counts every delivery of a reply subject against that one answer, so when two copies sharing one reply inbox reached the same agent connection (a request sent while the agent was replacing its connection, then resent on its hello), neither answer was allowed: the broker logged two "Publish Violation" errors and the request waited for a later resend or its timeout. Agents and the NATS configuration are unchanged.

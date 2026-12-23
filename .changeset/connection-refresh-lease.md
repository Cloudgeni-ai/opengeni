---
"@opengeni/db": patch
"@opengeni/network": patch
---

Refreshing a connection's OAuth token no longer holds a database connection, a transaction or a lock while the provider answers. The refresh claims a short lease on the connection's row (migration 2147), calls the provider, and stores the answer only while the lease is still its own; other processes wait without a connection. A refresh token is never sent twice: when the process that sent it died, or the provider got the request and never answered, the connection asks for a new sign-in instead of risking that the provider ends the whole grant. Providers that keep the same refresh token are asked again as before.

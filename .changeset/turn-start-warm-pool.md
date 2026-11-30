---
"@opengeni/db": patch
"@opengeni/config": patch
"@opengeni/worker-bundle": patch
---

Turns start faster. The turn worker keeps at least 4 database connections open between turns (`OPENGENI_WORKER_DATABASE_WARM_CONNECTIONS`; the control worker keeps none). It is a floor, not extra connections: connections in use count toward it, so a worker holds max(its peak concurrent use, 4), never more than the pool maximum. It warms them because a new connection plans every query from scratch: a session read took 61 ms on a new connection and 5 ms on a warm one, and turns usually arrive less often than the 30-second idle timeout. The claim also starts loading provider credentials as soon as the capability settings are read, alongside the session read, and starts the human-input and approval resume reads as soon as the trigger is read; results and errors are unchanged. New worker metrics show pool behaviour: `opengeni_database_pool_connections_opened_total`, `opengeni_database_pool_connection_open_seconds` and `opengeni_database_pool_transaction_admission_seconds` (pool wait, any connection open, and BEGIN). `createDb` takes `poolObserver` and `warmConnections` for the same.

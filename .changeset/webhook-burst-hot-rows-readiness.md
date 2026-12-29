---
"@opengeni/db": patch
"@opengeni/core": patch
"@opengeni/api-router": patch
---

Concurrent deliveries to one event source no longer wait on each other: recording a delivery refreshes the source's `last_delivery_at` at most once a minute and never waits for that row, and an automation's event dispatch time is written only when it moves. API readiness probes read on a one-connection pool of their own (new optional `AppDependencies.readinessDb`) and keep a passing model-catalog check for a minute, so a burst that holds every shared database connection no longer takes replicas out of the load balancer. The API's shared pool now reports `opengeni_database_pool_transaction_admission_seconds{pool="api"}`, and the API and worker pools report `opengeni_database_pool_transactions_waiting` (transactions waiting for a connection). `observeDatabasePool` moved to `@opengeni/db` and takes an optional `incrementGauge`; `DatabasePoolObservation` gains a `transaction_waiting` variant, and `DedicatedDatabasePoolOverrides` is exported.

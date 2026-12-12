---
"@opengeni/worker-bundle": patch
---

Turns start faster: the turn worker now keeps 8 database connections warm between turns instead of 4. After a turn's claim commits, its reads start together on seven connections (eight for a Codex subscription turn), so with four warm the last three waited 50 to 100 ms each for a new connection, and one of them was the read `turn.started` depends on. In production that wait added about 35 to 56 ms to a claim of 354 to 446 ms. Each turn worker holds 8 idle backends between turns instead of 4; the pool maximum of 10 and the connection budget are unchanged, and `OPENGENI_WORKER_DATABASE_WARM_CONNECTIONS` still overrides the floor.

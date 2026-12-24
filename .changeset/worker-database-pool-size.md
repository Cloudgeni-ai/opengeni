---
"@opengeni/config": minor
"@opengeni/worker-bundle": minor
---

`OPENGENI_WORKER_DATABASE_POOL_MAX` sets how many connections each worker process opens to PostgreSQL. The default stays 10. A smaller pool kept open for longer uses less PostgreSQL memory and CPU than a large one that is replaced often.

---
"@opengeni/db": minor
"@opengeni/core": minor
"@opengeni/api-router": minor
"@opengeni/worker-bundle": minor
---

An API or worker whose readiness connection stops answering without closing is ready again at the next probe. Before, it stayed unready for as long as that connection stayed open. The API also waits until the pool that serves its requests answers, so a pod whose request pool is full and entirely silent still gets no traffic. `@opengeni/db` exports `createReadinessPool`, and embedding hosts can pass one as `readinessPool`; without it readiness works as before.

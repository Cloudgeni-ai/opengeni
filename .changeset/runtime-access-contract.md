---
"@opengeni/db": minor
---

Migrations now declare which rights the runtime database role holds on each table and routine, in `opengeni_private.runtime_access_contract` (migration 2151). A release accepts a table or a `SECURITY DEFINER` function newer than itself only when its declared rights are exactly the rights the runtime holds and the object passes the same safety checks as before. A new function the runtime calls therefore no longer needs a release that knows it first. If you gave the runtime role rights on your own tables in OpenGeni's data schema or in `opengeni_private`, declare them with `opengeni_private.declare_runtime_access` in the same migration run, or move them to your own schema: the API and workers do not start while such a table has undeclared rights.

---
"@opengeni/db": minor
---

Migrations now declare which rights the runtime database role holds on each table and routine, in `opengeni_private.runtime_access_contract` (migration 2151). A release accepts a table or a `SECURITY DEFINER` function newer than itself only when its declared rights are exactly the rights the runtime holds and the object passes the same safety checks as before. A new function the runtime calls therefore no longer needs a release that knows it first. Role provisioning ends by granting every declared right, and readiness reports one that is missing.

If you keep tables of your own in Opengeni's data schema or in `opengeni_private` and gave the runtime role rights on them, the upgrade declares those rights for you, once, for every table the release before it accepted. Provisioning keeps them from now on. A table you add later must be declared, or the API and workers do not start: as the migration owner, in one transaction, run `SELECT set_config('opengeni.migration_application_roles', '["opengeni_app"]', true)` with your runtime role's name, then `SELECT opengeni_private.declare_runtime_access('table', 'your_table', '{SELECT,INSERT}')`. `docs/migrations-expand-contract.md` has the details.

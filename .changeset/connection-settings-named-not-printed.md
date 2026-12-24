---
"@opengeni/api-router": patch
"@opengeni/config": patch
"@opengeni/db": patch
"@opengeni/events": patch
"@opengeni/observability": patch
"@opengeni/worker-bundle": patch
---

A malformed database or NATS URL now stops the API, workers and database commands with an error that names the setting, such as `OPENGENI_MIGRATIONS_DATABASE_URL`, and never repeats the value. A URL that the driver would misread, such as one with an unencoded `/`, `?` or `#` in the password, is refused the same way. Percent-encode those characters, also in an address list and in file paths given as URL parameters. A database name may contain `@`, but not with a `.`, `:` or `/` after it, because that looks like a host. A role that `db:provision-roles` may not change is reported without its new password, and the chart's compute database Job no longer prints connection errors that repeat parts of the URL. `db:provision-roles` now takes the same lock as `db:migrate`, so two role setups, or a role setup and an upgrade, no longer fail with `tuple concurrently updated` when they overlap.

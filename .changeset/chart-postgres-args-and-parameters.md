---
"@opengeni/deployment": patch
---

The bundled PostgreSQL now accepts `postgres.args` and `postgres.parameters` together; before, only one of them took effect. If the same setting is in both, `postgres.parameters` wins. Installations that set both get one PostgreSQL restart on the next upgrade. Others see no change.

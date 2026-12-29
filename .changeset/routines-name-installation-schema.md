---
"@opengeni/db": patch
---

On an installation that keeps its tables in a schema of its own, documents can finish indexing and an organization's own Claude subscription models can be read. A new check fails when a database routine looks in `public` instead of the installation's schema.

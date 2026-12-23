---
"@opengeni/db": patch
---

A Code Mode call and every session event append hold the session's rows for fewer database round trips: statements that don't depend on each other are sent together, and the tenant check at the end of a session write travels with its COMMIT. A write under the wrong tenant still rolls back and still reports the tenant that was found.

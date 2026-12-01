---
"@opengeni/db": patch
---

Connection lifecycle facts (`connection.created`, `connection.revoked`) now classify Nango-backed connections (`nango:<integration key>` provider domains) by service instead of recording them as `other`: Gmail, Google Calendar and Google Drive count as `google` and X as `x`, the same class as the native connectors, and an operator-defined key whose first word names a known service (for example `nango:slack`, `nango:microsoft-teams`) gets that service's class. Facts already exported keep their class. New contract tests pin the lifecycle fact lists that the managed analytics sink mirrors and the `integration_connect_started`/`integration_connect_finished` PostHog event names and properties that dashboards read.

---
"@opengeni/db": patch
"@opengeni/contracts": patch
"@opengeni/react": patch
---

Connection lifecycle facts (`connection.created`, `connection.revoked`) now classify Nango-backed connections (`nango:<integration key>` provider domains) by service instead of recording them as `other`: Gmail, Google Calendar and Google Drive count as `google` and X as `x`, the same class as the native connectors, and an operator-defined key whose first word names a known service (for example `nango:slack`, `nango:microsoft-teams`) gets that service's class. The browser's PostHog `integration_class` uses the same rule through the new `nangoConnectionClass` in `@opengeni/contracts`, so both sources agree. Facts already exported keep their class, so a Nango connection created before this release and revoked after it shows `other` when created and its service when revoked. New contract tests pin the lifecycle fact lists that the managed analytics ingester mirrors and the `integration_connect_started`/`integration_connect_finished` PostHog event names and properties that dashboards read.

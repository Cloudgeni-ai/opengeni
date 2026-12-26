---
"@opengeni/worker-bundle": patch
---

The Helm chart's bundled Temporal server keeps 16,000 workflow cache entries in memory instead of 128,000, which saves up to about 1 GB on an installation with many chats. A workflow that is no longer in memory is read from Postgres when it is needed. Set `temporal.workflowCacheSize` for another size, or `null` for Temporal's default. The change restarts the bundled Temporal server once.

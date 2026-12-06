---
"@opengeni/worker-bundle": patch
---

Archiving, storage maintenance, Knowledge indexing, site sign-in checks and wake maintenance no longer stop when the worker running a pass goes away, for example during a deploy. Each pass now reports that it is alive while it runs, so a lost worker is noticed within a minute and the next scheduled pass runs. Before, the archive could stop for up to an hour and the others for up to five minutes.

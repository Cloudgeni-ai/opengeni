---
"@opengeni/db": patch
---

The early warning that a pool of Claude or ChatGPT accounts is running out is now on. The check was already part of the worker, but the application role wasn't allowed to run it (migration 2219), so nobody was told. The first check only tells people about pools that are running out or empty at that moment.

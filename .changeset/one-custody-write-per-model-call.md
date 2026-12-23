---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

Send each model request of a connected subscription with fewer database round trips before it: the request's reservation settles the answer before it, and the start receipt no longer blocks the reservation

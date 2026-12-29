---
"@opengeni/core": patch
---

A request that needs the workspace's model catalog, such as every first-party tool call, no longer validates and rebuilds the catalog each time. The catalog rows are still read on every request, and any change to them or to the deployment's settings takes effect at once.

---
"@opengeni/core": patch
"@opengeni/db": patch
---

Two self-hosted fixes.

- A `helm upgrade` that would delete the release's running in-cluster Postgres, Temporal, NATS, Garage or MinIO (for example because the profile values file used at install was left out) now fails with the workloads it would delete. `upgradeGuard.allowRemoval` removes one on purpose. Fresh installs and offline renders (`helm template`, Argo CD) are unchanged.
- Installs with local access (`OPENGENI_PRODUCT_ACCESS_MODE=local`, the chart default) can start Only me chats. Hosted and managed access are unchanged.

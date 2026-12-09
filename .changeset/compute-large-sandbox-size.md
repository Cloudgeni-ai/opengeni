---
"@opengeni/config": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/runtime": minor
---

A session can ask for a larger Opengeni compute sandbox with `sandboxSize: "large"` on create, for heavy work such as a full typecheck or database test suites. A deployment offers it by setting `OPENGENI_COMPUTE_LARGE_MEMORY_MIB` (and optionally `OPENGENI_COMPUTE_LARGE_VCPUS`, `..._LARGE_MEMORY_REQUEST_MIB`, `..._LARGE_CPU_REQUEST_MILLIS`, `..._LARGE_DISK_MIB`); the standard size stays the default for everyone. A create is never refused over it: where the large size is not offered, or a large sandbox cannot be placed, the session gets the standard size and is told so. A large sandbox's warm time is priced at the standard rate times how much larger it is, only for the sessions that ask. Migration 1952 (rolling) adds the nullable `sessions.sandbox_size` and lets agent-created children carry it.

---
"@opengeni/config": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/runtime": minor
"@opengeni/sdk": minor
---
A session can ask for a larger Opengeni compute sandbox with `sandboxSize: "large"` on create, for heavy work such as a full typecheck or database test suites. A deployment offers it by setting `OPENGENI_COMPUTE_LARGE_MEMORY_MIB` (and optionally `OPENGENI_COMPUTE_LARGE_VCPUS`, `..._LARGE_MEMORY_REQUEST_MIB`, `..._LARGE_CPU_REQUEST_MILLIS`, `..._LARGE_DISK_MIB`; unset requests scale with the box), and bounds how many new large boxes one organization starts while it runs that many with `OPENGENI_COMPUTE_LARGE_MAX_PER_ORGANIZATION` (default 3). The standard size stays the default for everyone. A create is never refused over it: where the large size is not offered, the organization is on a Free or unpaid plan, it is at its cap, or a large sandbox cannot be placed, the session gets the standard size and is told so once. A large sandbox's warm time is metered and priced as that many standard sandboxes, so box-time limits and Insights weigh it, only for the sessions that ask. Migration 1952 (rolling) adds the nullable `sessions.sandbox_size` and lets agent-created children carry it. The per-organization cap counts running large boxes when a new box is admitted, under the organization lock, for turns and for opening a desktop, terminal or file editor; a sleeping large box holds no slot and always wakes at its own size. Migration 1979 (rolling) adds an organization-wide large-box count, created without runtime EXECUTE; until a later migration grants it, admission counts workspace by workspace. An invalid large size is not offered and is logged, never a boot failure.

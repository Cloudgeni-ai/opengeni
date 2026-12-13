---
"@opengeni/runtime": patch
---

Browser keepalives no longer wake sleeping compute sandboxes. A running browser still receives its hold, and an actual browser request can still wake its sandbox.

---
"@opengeni/api-router": patch
---

A machine agent on a new Windows installation now connects even when Windows hasn't fetched the server's root certificate yet. The agent's live connection trusts the bundled public root certificates together with the system's own, and picks up a root certificate added to the system later without a restart.

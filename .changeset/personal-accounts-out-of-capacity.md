---
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

An answer no longer fails when four of a person's own subscription accounts in a row turn out to be used up. It goes on to their next account, and waits when none is left, as it already did with shared accounts.

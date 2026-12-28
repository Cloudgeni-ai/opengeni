---
"@opengeni/api-router": patch
---

A machine agent now trusts the root certificates of its system on every connection, not only the live one: enrollment, updates, streams, Codemode and GitHub requests also work behind a company proxy whose root certificate is only in the system's store. The store is read only when the bundled root certificates aren't enough. Updates still need our release signature.

---
"@opengeni/contracts": minor
"@opengeni/tool-gateway": minor
"@opengeni/codemode": minor
"@opengeni/db": patch
---

A tool definition is validated, copied, frozen, measured and digested once per process instead of for every turn attempt that offers it. Catalogs, digests and refusals are unchanged. The entries of a gateway or attempt catalog built in the process are now shared and always frozen; a catalog that is parsed or verified still belongs to its caller.

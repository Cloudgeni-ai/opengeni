---
"@opengeni/api-router": patch
"@opengeni/codemode": patch
"@opengeni/contracts": patch
---

Calling a Code Mode tool from a command no longer downloads every tool's schemas first. The native client names the tool it wants, and the API answers with that tool instead of the whole catalog, which is often one to three megabytes.

---
"@opengeni/codemode": patch
"@opengeni/db": patch
---

`@opengeni/db` and `@opengeni/codemode` now declare the zod their types refer to, so type checking works with package managers that hide undeclared packages. `@opengeni/db` uses your project's zod, from 4.2.1, instead of carrying its own copy.

---
"@opengeni/contracts": patch
"@opengeni/artifact-tool": patch
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/api-router": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
---

Import Excel dates saved in ISO form as the date and time the file says; they became a date around 1905. A value that is not a clear date stays text, and the import notes list its cell in an optional `dates` next to `saved` and `empty`. Workbooks with dynamic arrays such as `FILTER` and `XLOOKUP` now import with the values saved in the file. Every array formula, including one in a single cell, is held as its saved values, because calculating it as an ordinary formula could give a different result; one saved without a value imports empty, and the import notes list it.

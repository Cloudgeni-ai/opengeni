---
"@opengeni/api-router": patch
"@opengeni/core": patch
---

Importing a large Word, Excel or PowerPoint file no longer holds up everything else the API is doing. The import runs in its own process with limits on time and memory, and stops when the request is cancelled. One file is imported at a time per API process; the others wait their turn and, if it takes too long, are asked to try again.

---
"@opengeni/core": patch
---

Requests that wait for a slow machine keep sharing one check of its connection at most every half second. Before, a check that started at the same moment the one before it was forgotten could be followed at once by an extra one.

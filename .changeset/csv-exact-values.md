---
"@opengeni/artifact-tool": patch
---

CSV import leaves out a leading byte order mark and keeps whole numbers it can't store exactly, such as long account numbers, as text.

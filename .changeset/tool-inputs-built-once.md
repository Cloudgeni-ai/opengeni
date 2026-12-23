---
"@opengeni/api-router": patch
---

The API builds the input schemas of its own tools once instead of on every tool request. Connecting to it and listing its tools takes a seventh to a tenth of the processor time; what is listed is the same, byte for byte.

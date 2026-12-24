---
"@opengeni/codemode": patch
"@opengeni/runtime": patch
---

A turn no longer keeps several copies of every tool's definition in memory: each step that prepares a tool now holds only the part it calls.

---
"@opengeni/runtime": patch
---

A process that handles screenshots and photos gives the memory they took back to the system once they are done, instead of holding up to a few hundred megabytes for as long as it runs. The images are byte-identical.

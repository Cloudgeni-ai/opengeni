---
"@opengeni/runtime": patch
---

Two requests that read the same finished workspace file import at the same moment now both report the saved file. Before, one could fail with "temporarily unavailable" while the other was removing the result, although the file was in place.

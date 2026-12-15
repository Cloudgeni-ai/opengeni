---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Large shell outputs reach the model faster. Cutting `exec_command` output down to its token budget used to encode every character separately, which cost about 0.15 seconds of worker CPU per MB of output (a 10 MB `cat` spent over a second there). It now takes one linear pass, about 7 ms per MB, and returns exactly the same text as before. Set `OPENGENI_SANDBOX_SDK_OUTPUT_TRUNCATION=1` to switch back to the previous implementation.

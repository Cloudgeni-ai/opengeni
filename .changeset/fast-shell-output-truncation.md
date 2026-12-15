---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

Large shell outputs and large file reads reach the model faster.

- Cutting `exec_command` output down to its token budget used to encode every character separately, which cost about 0.15 seconds of worker CPU per MB of output (a 10 MB `cat` spent over a second there). On compute sandboxes, Connected Machines, Modal, OpenSandbox and the durable Docker and local shells it now takes one linear pass, about 7 ms per MB, and returns exactly the same text as before. Set `OPENGENI_SANDBOX_SDK_OUTPUT_TRUNCATION=1` to switch back to the previous implementation.
- Reading a file larger than 512 KB from a compute sandbox or Connected Machine (`view_image`, `apply_patch`, downloads) used one round trip per 512 KB chunk, one after another. Up to four chunk requests are now in flight at once. Each chunk is still admitted right before it is sent, and the bytes, their order and the handling of a file that changes during the read are unchanged.

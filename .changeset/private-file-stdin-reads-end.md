---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

A private file streamed into a sandbox over stdin (secret files, the secret leak ledger, placement-private writes and the browser controller's private files) can no longer leave a process in the sandbox waiting for its input. Before, if the provider's stdin write failed or the writer stopped, the decoder waited on stdin until the sandbox stopped. Now its read ends at a limit (the caller's own wait plus 60 seconds, plus one second per 64 KiB). The command then fails, and its partial files are removed. A payload that arrives short now also fails, instead of being decoded truncated. Sandbox environment verification also stops retrying command cleanup once it stops waiting for it, before it terminates the verification sandbox. Before, that cleanup kept calling the provider for the already-terminated sandbox.

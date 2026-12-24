---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

An agent is no longer told to try again when a call to an MCP server without a stored connection failed after it was sent, for example because no answer came in time. It reads that the outcome is uncertain. Calls that are known not to have run, and tools that only read, keep the previous text.

---
"@opengeni/agent-proto": patch
---

The machine agent can now upload a file straight to signed storage addresses, in one request or in parts, the same way on Windows, macOS and Linux. It fails instead of sending a file that changed since its size and SHA-256 were read. Nothing uses it yet.

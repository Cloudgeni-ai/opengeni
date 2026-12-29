---
"@opengeni/agent-proto": patch
---

The machine agent can now download a file from a signed address straight to its place on disk, the same way on Windows, macOS and Linux. It checks the size and SHA-256 before the file appears, continues after a broken connection, and can be followed and cancelled. Nothing uses it yet.

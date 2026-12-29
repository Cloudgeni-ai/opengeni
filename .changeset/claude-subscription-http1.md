---
"@opengeni/runtime": patch
---

Claude subscription requests use ordinary HTTP/1.1 connections again, as Claude Code does: no shared HTTP/2 connection and no warm-up requests. Anthropic API keys and other providers keep the shared connections.

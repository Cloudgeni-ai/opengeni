---
"@opengeni/runtime": patch
"@opengeni/config": patch
"@opengeni/codemode": patch
---

Sandbox commands, patches and image views no longer wait for the turn's remote tool lists, and each worker keeps remote MCP servers' tool lists across turns (keyed by workspace, person, server configuration and the exact credential; refreshed after a minute, dropped after ten). `OPENGENI_MCP_TOOL_LIST_CACHE_ENABLED=false` turns the cache off.

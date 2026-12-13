---
"@opengeni/runtime": patch
"@opengeni/core": patch
---

One MCP server may now use the catalog's whole byte allowance. Its tools/list was trimmed at 4 MiB even when the 16 MiB budget shared by every server in the turn had room. So a large server lost the tail of its tools, by name, on every turn, and connector-permissions discovery refused its catalog outright. The per-server byte ceiling now equals the shared budget, as the per-server count ceiling already did. The shared budget still bounds all servers together, and each definition is still limited to 512 KiB. When the shared budget does trim a server, the model is now told that the connected integrations together list more tools than one turn can hold, instead of being told that this integration does.

---
"@opengeni/sdk": patch
---

Large arguments and results of old tool calls can be moved from PostgreSQL to object storage after 14 days. It is off by default (`OPENGENI_TOOL_CALL_STORAGE`). Previews and lists read nothing from storage, and a read that asks for the full content gets all of it.

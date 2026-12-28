---
"@opengeni/runtime": patch
---

A turn uses less memory when it has many MCP tools: a listed tool becomes a runnable tool, with its approval, containment and ordering wrappers, the first time it is needed instead of before every model request. Model requests, approvals and error texts are unchanged.

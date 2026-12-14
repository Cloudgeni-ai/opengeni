---
"@opengeni/runtime": patch
---

On model routes that load tools through `tool_search` and `tool_invoke`, the agent is now told to call a loaded tool through `tool_invoke` only. Before, it could also call the tool by its own name, and a provider that accepts only declared tool names ran a different tool instead, which left the agent repeating that tool.

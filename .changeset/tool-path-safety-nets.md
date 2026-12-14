---
"@opengeni/runtime": patch
---

On model routes that call loaded tools through `tool_invoke`, a call whose tool name also carries its arguments (as the model's own argument markup or a JSON object), or whose arguments arrive as text, now runs the intended tool when it can be read unambiguously; otherwise it says how to call `tool_invoke`. When a listed tool rejects arguments that look meant for another tool, its error now says to call loaded tools through `tool_invoke`.

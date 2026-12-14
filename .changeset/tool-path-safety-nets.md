---
"@opengeni/runtime": patch
---

On model routes that call loaded tools through `tool_invoke`, a call whose tool name also carries its arguments (as the model's own argument markup or a JSON object), or whose arguments arrive as text, now runs the intended tool when it can be read unambiguously and completely; otherwise it says how to call `tool_invoke`. When a listed tool (including `request_human_input`) rejects arguments that exactly fit a loaded tool, its error now says to call loaded tools through `tool_invoke`.

Attaching a chat's first repository mid-chat no longer adds `repository_skill_read` to the request's tools, which lost the prompt cache: it stays behind tool search (or, with no search that turn, the repository Skill index says to read SKILL.md with file tools) until the chat's next prompt epoch. Chats whose epoch already lists it are unchanged. New `BuildAgentOptions.repositorySkillReader` (`"listed"`, `"searchable"` or `"files"`, or a function read at the start of each run; default `"listed"`) selects this for hosts that build agents themselves.

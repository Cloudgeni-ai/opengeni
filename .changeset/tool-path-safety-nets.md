---
"@opengeni/runtime": patch
---

On model routes that call loaded tools through `tool_invoke`, a call whose tool name also carries its arguments (as the model's own argument markup or a JSON object), or whose arguments arrive as text, now runs the intended tool when it can be read unambiguously and completely; otherwise it says how to call `tool_invoke`. When a listed tool (including `request_human_input`) rejects arguments that exactly fit a loaded tool, its error now says to call loaded tools through `tool_invoke`.

Attaching a chat's first repository mid-chat no longer changes the request's tool list, which lost the prompt cache. `repository_skill_read` then stays behind tool search (or, with no search that turn, the repository Skill index says to read SKILL.md with file tools), and in a configured agent's chat whose prompt epoch has neither tool search nor a GitHub API tool, the GitHub API tools wait for the next epoch. Chats whose epoch already lists them are unchanged. New `BuildAgentOptions.repositorySkillReader` (`"listed"`, `"searchable"` or `"files"`; default `"listed"`) selects this for hosts that build agents themselves.

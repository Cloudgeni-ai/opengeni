---
"@opengeni/runtime": patch
"@opengeni/contracts": patch
---

On model routes that call loaded tools through `tool_invoke`, a call whose tool name also carries its arguments (as the model's own argument markup or a JSON object), or whose arguments arrive as text, now runs the intended tool when it can be read unambiguously and completely; otherwise it says how to call `tool_invoke`. When a listed tool (including `request_human_input`) rejects arguments that exactly fit a loaded tool, its error now says to call loaded tools through `tool_invoke`.

New sessions get first-request tools revision 3 (`CURRENT_FIRST_REQUEST_TOOLS_REVISION`): a sandbox chat lists `repository_skill_read` in every request from the start, so attaching its first repository mid-chat no longer changes the tool list and misses the prompt cache. Until a repository is attached the tool answers that the chat has none. Existing sessions keep their revision. During a rolling deploy, a worker older than this change renders a revision-3 chat without the tool, so such a chat can miss the cache once when it moves between old and new workers.

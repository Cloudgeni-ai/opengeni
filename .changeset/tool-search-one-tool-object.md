---
"@opengeni/runtime": patch
---

A model response that both calls a deferred tool it already knows and finds that same tool with native `tool_search` no longer stops the turn with "Client tool_search execute() returned a tool that conflicts with an existing available tool." The search handed the runner the bare tool while the call bound a wrapped copy, and the SDK rejects two objects for one tool name. Tools bound outside the agent's tool list (native search results and remembered deferred names) now get the agent's own view of the tool, the same object its tool list carries, so they also run with the repeat guard, oversized-result store, finished-command and setup-notice wrappers like listed tools. If the two ever still differ in one response, the search's object is kept and a `tool_search_identity_conflict` warning names the tool. `repeatGuardedToolResolver` and `commandCompletionToolResolver` are replaced by `agentToolViewResolver`.

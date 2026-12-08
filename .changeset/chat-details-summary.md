---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/core": patch
"@opengeni/db": patch
"@opengeni/runtime": patch
"@opengeni/api-router": patch
"@opengeni/worker-bundle": patch
---

Add `GET /v1/workspaces/:workspaceId/sessions/:sessionId/details` and `client.getSessionDetails(workspaceId, sessionId)`: a cheap summary of a chat for its Details panel, from stored data and without model calls. It returns the context in use (`usedTokens`, `windowTokens`, `compactAtTokens` and `parts` by kind, summing to `usedTokens`), the chat's connectors and how many need reconnecting, the instruction layers applied, and the Knowledge scopes the chat can search. Values the server cannot know are null. The worker now records a small content-free summary of each model request with that call's usage (migration 1931), so the read takes one small row and never loads the captured request.

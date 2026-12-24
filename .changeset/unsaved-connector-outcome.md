---
"@opengeni/runtime": patch
"@opengeni/worker-bundle": patch
---

An agent is no longer told to try again when a connector action was sent but its outcome could not be saved. A lost database connection is retried for up to 15 seconds. After that the agent gets the provider's own answer, or reads that the outcome is uncertain when there is none. A question from an MCP server that could not be saved is not asked, and the agent is told so.

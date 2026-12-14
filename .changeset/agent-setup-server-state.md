---
"@opengeni/sdk": minor
---

Guided agent setups are kept on their chat: `getAgentSetup`, `updateAgentSetup` (at a revision) and `activateAgentSetup`, which turns a ready-made agent's setup on once, with its chosen tools, scope, approvals, trigger and, for a template whose `setup.posts` offers it, what it posts (`AgentSetupPosts`: `critical`, `bugs` or `all`). A saved change appends the `session.agent_setup.changed` session event.

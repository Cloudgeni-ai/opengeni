---
"@opengeni/sdk": minor
---

Guided agent setups are kept on their chat: `getAgentSetup`, `updateAgentSetup` (at a revision) and `activateAgentSetup`, which turns a ready-made agent's setup on once, with its chosen tools, scope, approvals, what it posts (`posts`: `critical`, `bugs` or `all`, for a template whose `setup.posts` offers it) and trigger. A saved change appends the `session.agent_setup.changed` session event.

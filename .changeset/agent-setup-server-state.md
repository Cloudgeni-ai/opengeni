---
"@opengeni/sdk": minor
---

Guided agent setups are kept on their chat: `getAgentSetup`, `updateAgentSetup` (at a revision; a save may carry the choice, the `plan` the chat saved, or both) and `activateAgentSetup`, which turns a ready-made agent's setup on once, with its chosen tools, scope, approvals, trigger, the plan (named in the request as the plan shown) and, for a template whose `setup.posts` offers it, what it posts (`AgentSetupPosts`: `critical`, `bugs` or `all`). A ready-made agent's setup chat saves its plan with the first-party tool `agent_setup_plan_save`, which no other chat lists. A saved change appends the `session.agent_setup.changed` session event. `createEventSource` takes an optional `idempotencyKey` for a webhook: the same person repeating the same request gets that webhook back (without its signing secret) while it isn't disabled or deleted, even from concurrent requests; the key with a different request is refused (409).

---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/api-router": minor
---

New opt-in `agent.readChats`: the agent can find and read, as conversation text only, every chat the person its turn acts for can open, through the existing `sessions_list` and `session_events` tools. It adds no other session operation, widens no route or scope, and is off unless set. It is for agents without the session tools and is refused while `subagents` is on; `agentAccess` and `capabilities` keep their meaning.

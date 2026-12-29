---
"@opengeni/api-router": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/runtime": minor
"@opengeni/worker-bundle": minor
---

Agents in a workspace with decision cards on (still off by default) know that questions, approvals, access and paused goals stand in the person's stack too: `decision_card` lists them and can move one with a reason, but never answers one. `request_human_input` says when a card fits better and takes an optional `priority` with a reason. When the person writes in a chat whose cards wait for them, the agent is told which, so it can record the answer. The `decision_card` definition is a third smaller. Without decision cards, tools, model requests and events stay as they were.

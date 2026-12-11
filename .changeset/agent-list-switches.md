---
"@opengeni/api-router": minor
"@opengeni/contracts": minor
"@opengeni/core": patch
"@opengeni/db": minor
"@opengeni/react": minor
"@opengeni/sdk": minor
"@opengeni/worker-bundle": patch
---

An agent's repositories can be turned off without removing them. On the agent page, every row under When it works and Repositories now has the same ⋯ and switch in the same place, removing an entry for good is in the row's ⋯ menu instead of a trash button beside it, and Repositories adds with the same + on its title as When it works. `SelectMenu` takes `trigger="icon"` to open a combobox from a small + icon button.

- `enabled` on an agent's repositories (`AgentRepository`, `AgentRepositoryInput`). Absent means on, so existing agents need no migration. A repository that is off stays on the agent, but new chats don't open it and its GitHub triggers don't start for events about it; with every one off they start for none. Like removing one, turning it off doesn't take it out of a chat that already has it. Turning one back on restores it.
- `PATCH /agents/:id` with `repositories` takes `enabled` per repository; an item that omits it keeps the state the agent has (a new one is on), so older clients don't turn repositories back on. Turning one on or off is not adding one and needs no GitHub access.
- A GitHub trigger that names its own repositories doesn't start for an event about one of the agent's repositories that is off.
- Turning on a schedule of a ready-made agent that needs a repository is refused with "Its repositories are all off" when the agent has repositories but none is on; the Enable page and the Add automation dialog say so before.

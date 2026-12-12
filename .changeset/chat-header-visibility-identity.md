---
"@opengeni/react": patch
---

The calm chat header shows who can see a chat and what runs it again, as small quiet items next to the title: a lock and "Only me" or people and "Workspace" (opening the access menu as before), then the chat's agent, or its model and effort when it has no agent (opening the composer's model picker). The "…" menu holds actions only: the model, machine and access rows are gone from it, and Share holds just the link actions. Visibility, agent and model share one quiet look, and the model shows the same mark as the composer's picker. The header of a chat beside another in a split shows who can see it too. On phones and in narrow title bars each item keeps just its icon, and the title gives way first.

Everywhere, including embeds, the access control is the same quiet item instead of a bordered chip, and says "Only me" instead of "Private".

New: `useSessionAgentRead` (from `@opengeni/react/session-avatar-model`) returns the chat's agent and whether its read is still on its way.

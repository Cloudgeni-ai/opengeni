# Decision cards: a priority instead of a place

A card in the person's stack is ordered by a number from 5 (being lost right
now) to 1 (good to know), the nearest deadline, then age. Agents no longer place
cards beside each other, so none has to read the stack before it posts. An agent
sees only its person's cards from its own workspace. No system prompt text
changes, and only workspaces with `decisionCardsEnabled` have the tool.

What the model sees differently, only in a top-level chat of a workspace that
turned cards on:

- `decision_card` describes the five priorities instead of `place`. The action
  `move` becomes `priority`, which changes only the agent's own cards.
- `post`, `priority` and `list` return `priority`, and `theySetPriority` when the
  person chose it. `position` and `waiting` count this workspace's cards.
- `list` and `answer` cover this workspace only. `youKeepTheirStack` is gone.

SIZE

Cache: the tool's description and schema change for chats that already have it.
No workspace had cards turned on in a release with the old text, so no running
chat pays for it.

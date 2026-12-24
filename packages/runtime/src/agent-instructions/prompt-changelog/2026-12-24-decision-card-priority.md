# Decision cards: a priority instead of a place

A card in the person's stack is ordered by a number from 5 (being lost right
now) to 1 (good to know), the nearest deadline, then age. Agents no longer place
cards beside each other, so none has to read the stack before it posts. An agent
sees only its person's cards from its own workspace. No system prompt text
changes, and only workspaces with `decisionCardsEnabled` have the tool.

What the model sees differently, only in a top-level chat of a workspace that
turned cards on:

- `decision_card` describes the five priorities instead of `place`. The action
  `move` becomes `priority`: the agent's own cards, or another chat's in this
  workspace with a new argument `because`, which the person reads on the card.
- `post`, `priority` and `list` return `priority`, and `theySetPriority` when the
  person chose it. `list` gives `priorityBecause` when another agent changed it;
  a shared chat gets only a reason that was written in a shared chat.
  `position` and `waiting` count this workspace's cards.
- The phone alerts for a decision with priority 5 or 4. Before, it was the card
  that landed first.
- `list` and `answer` cover this workspace only. `youKeepTheirStack` is gone.

Description and schema go from 8,148 to 8,252 bytes, and from 2,371 to 2,316
o200k_base tokens.

Cache: the tool's description and schema change for chats that already have it.
No workspace had cards turned on in a release with the old text, so no running
chat pays for it.

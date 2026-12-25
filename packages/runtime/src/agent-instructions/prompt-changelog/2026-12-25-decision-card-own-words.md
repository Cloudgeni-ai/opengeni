# Decision cards: ask on a card, and cards only words can answer

In their first use with a real workspace, agents asked at the end of a reply
instead of on a card when the person was in the chat, so the question never reached the
stack. And a card that asked for something only the person could write, such as
an address, still showed a yes button that answered nothing. No system prompt text
changes, and nothing changes for a chat whose workspace has not turned on
`decisionCardsEnabled`.

What the model sees differently, only in a top-level chat of a workspace that turned
cards on:

- The description of `decision_card` gains, after "or also notify them.": "If you need
  their answer to go on, ask on a card, not at the end of your reply, even while they are
  in the chat. Don't repeat the question in the reply."
- `card.yesLabel` may be null, described as: "null when only their own words can answer:
  no yes button".
- Null on a card with a `draft` is refused: "Text goes out only on the person's yes, so
  this card needs a yes button".
- Recording a yes on such a card with action `answer` is refused: "This card has no yes
  button. Answer it in words".

Size in o200k_base tokens, description and schema together:

| Tool | Before | After |
| --- | --- | --- |
| `decision_card` | 2,025 | 2,088 |

Cache: the description and schema change for chats that already have the tool, once, at
the release that brings them.

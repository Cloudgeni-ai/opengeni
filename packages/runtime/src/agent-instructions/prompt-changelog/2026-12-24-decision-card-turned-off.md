# Decision cards: turned off while some waited

When a workspace turns `decisionCardsEnabled` off, nobody can see, answer or withdraw its
cards. Every decision that still waits there is now taken back, whether or not its agent said
what it would go on with, and the agent is told. No system prompt text or tool changes.

What the model sees, once in each chat with such cards:

- One `session_wait_timeout` update: "Decision cards were turned off in this workspace, so
  your card … is closed. The person may not have been able to answer, and nothing was decided.
  Don't go on with anything you said you would do without an answer: ask them in your reply
  first." One update names up to 20 cards.
- It takes the place of "Nobody answered your decision card … Carry on with that. …" for a
  card whose time comes after cards were turned off. A card without a time got no update
  before.

Size in o200k_base tokens, for one card with a short title: 60, where the other text is 63.

Cache: the update is a new item after what was already sent, so nothing sent before changes.

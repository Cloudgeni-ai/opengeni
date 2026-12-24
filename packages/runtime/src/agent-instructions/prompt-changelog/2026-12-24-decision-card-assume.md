# Decision cards: going on without an answer

An agent that can carry on no longer has to choose between waiting and asking
nothing. Its card says what it goes with if nobody answers, and when; then the
card closes with that and wakes it. No system prompt text changes, and only
workspaces with `decisionCardsEnabled` have the tool.

What the model sees differently, only in a top-level chat of a workspace that
turned cards on:

- `decision_card` takes `card.assume` (`pick`, `choiceId`, `at`). A decision needs
  `ifYouWait` or `assume`. A card with a `draft` can't have `assume`, and an `at`
  that has passed is refused.
- `withdraw` takes `because`, the reason the person reads, or `chose`, what the
  agent goes on with before they answer.
- `list` returns `assume`, and `wentWith` with `wentWithAt` for a card that closed
  that way. `answer` by `key` also records an answer on such a card.
- When the time comes, one `session_wait_timeout` update: "Nobody answered your
  decision card … by … UTC, so it closed with what you said you would go on with:
  …. Carry on with that. If they change it later, you get a message from them."
- An answer to a card the agent had gone on without adds to its context: "You had
  already gone on with this, without an answer: …. Their answer replaces it."

Description and schema go from 8,252 to 9,823 bytes, and from 2,316 to 2,809
o200k_base tokens.

Cache: the tool's description and schema change for chats that already have it.
No workspace had cards turned on in a release with the old text, so no running
chat pays for it. The update and the answer's context are new items after what
was already sent.

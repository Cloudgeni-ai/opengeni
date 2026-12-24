# Decision cards: an answer the person took back

A person can take back an answer an agent recorded for them. Their agents are told,
so none records it again. No system prompt text changes, and nothing changes for a
chat whose workspace has not turned on `decisionCardsEnabled`.

What the model sees differently, only in a top-level chat of a workspace that turned
cards on:

- `decision_card` says after its rule about `answer`: "If list shows theyTookBack, they
  took that answer back: answer again only with what they tell you afterwards."
- `list` shows such an answer: `theyTookBack` with its words on a card that waits
  again, and `takenBack` on the answer among the chat's own cards. A card none was taken
  back from is listed as before.
- The chat that posted the card gets a message, "Taken back: …" with the answer's
  words. Its context names the card and the answer, asks the agent
  to stop, undo what it did where that is safe and say what stays done, and tells how the
  card stands now.

Size in o200k_base tokens, description and schema together:

| Tool | Before | After |
| --- | --- | --- |
| `decision_card` | 1,945 | 1,969 |

Cache: the description changes for chats that already have the tool, once, at the
release that brings it. No workspace had cards turned on in a release with the old text.

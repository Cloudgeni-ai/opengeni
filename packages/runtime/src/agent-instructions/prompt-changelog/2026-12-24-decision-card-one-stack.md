# Decision cards: questions and approvals in the same stack

Questions a turn waits on, approvals, access and paused goals stand in the person's
stack beside the cards. The agent is told so, once, and the card tool says the rest
in fewer words. No system prompt text changes, and nothing changes for a chat
whose workspace has not turned on `decisionCardsEnabled`.

What the model sees differently, only in a top-level chat of a workspace that
turned cards on:

- `decision_card` says that a waiting question and an approval are cards of their own,
  so an agent posts none about them. A call that would run without asking still gets
  a card first when the person must say yes. A card never asks for a password, key or
  code; where the agent has secret questions, the text points to them. `list` returns them, `priority` moves one by
  `cardId` with a reason, and `answer` refuses them: only the person answers those.
- The same description says each rule once. Field descriptions that repeated it are
  gone, and dates and file ids are named by format instead of a pattern.
- `request_human_input` says when to use it and when a card instead, and takes a
  `priority` with a reason. A text with a NUL character is refused with what to fix,
  also without cards: the pause could not be stored, and the turn failed.
- When a person writes in a chat whose cards wait for them, the turn's operational
  notice names those cards by key and title, five at most: "[Opengeni cards] Your
  cards that wait for this person: … . When a message of theirs answers one, record
  it with decision_card, action answer, in their words." The same cards are named
  once, and again after a compaction. The line with one card is 46 tokens.

Sizes in o200k_base tokens, description and schema together:

| Tool | Before | After |
| --- | --- | --- |
| `decision_card` | 2,809 | 1,945 |
| `request_human_input`, cards on | 1,124 | 1,291 |
| `request_human_input`, cards off | 1,124 | 1,124, byte for byte the same |

Cache: `request_human_input` would change ahead of every message when a workspace
turns cards on, so a chat keeps the one its prompt epoch began with until its next
epoch. The line is a new item after what was already sent. `decision_card` changes
for chats that already have it; no workspace had cards turned on in a release with
the old text, so no running chat pays for it.

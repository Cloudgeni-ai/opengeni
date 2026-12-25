# Decision cards: the rule about questions stands where agents always see it

Agents kept asking at the end of a reply, so the question never reached the person's
stack. The rule against it stood only in the description of `decision_card`, a tool an
agent loads after it has decided to look for a card. It now also stands in the note on
`request_human_input`, which is in every request. No system prompt text changes, and
nothing changes for a chat whose workspace has not turned on `decisionCardsEnabled`.

What the model sees differently, only in a top-level chat of a workspace that turned
cards on:

- The note on `request_human_input` no longer ends "When you can carry on meanwhile,
  post a card with decision_card instead." It ends: "Unless you are just talking something
  through with them, never end a reply with a question you need answered, even while they
  are in the chat: post it with decision_card, then carry on or end your turn." Without the
  exception, an agent put a question on a card in a casual exchange of ideas.

The description of `decision_card` keeps its own sentence about it. A running chat keeps
the tool texts its prompt epoch began with, so until its next compaction that sentence is
the only place it can read the rule.

Size in tokens, counted with o200k_base for GPT and with Anthropic's `count_tokens` for
Claude Opus 5.6:

| Text | GPT before | GPT after | Claude before | Claude after |
| --- | --- | --- | --- | --- |
| The note on `request_human_input` | 52 | 80 | 69 | 99 |

Cache: nothing is rebuilt at the release. New chats get the new note, and a running chat
gets it with its next epoch, after a compaction.

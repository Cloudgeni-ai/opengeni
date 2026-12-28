# Decision cards: the system prompt says to ask on a card

Agents kept asking at the end of a reply, so the question never reached the person's
stack. The rule against it stood only in the description of `decision_card`, a tool an
agent loads after it has decided to look for a card, while the system prompt said when to
"end the turn with a question". That sentence now says where to ask. Nothing changes for a
chat without `decision_card`: a sub-session, a chat whose own permissions leave the tool
out, or a workspace that has not turned on `decisionCardsEnabled`.

What the model sees differently, only in a top-level chat of a workspace that turned
cards on:

- Under "Autonomy and persistence", "End the turn with a question only when the step is
  destructive, …" becomes "Ask the user only when the step is destructive, …", with the
  same conditions, followed by: "Unless you are just talking something through with them,
  ask with decision_card, never at the end of a reply, even while they are in the chat,
  then carry on or end your turn."

The description of `decision_card` keeps its own sentence about it. A running chat keeps
the system prompt its epoch began with, so until its next compaction that sentence is the
only place it can read the rule.

Tried with Claude Opus 5.6 at high effort on a local stack, in new chats: a task that lacks
one detail put its question on a card in four of four runs, two other tasks that need an
answer did in one run each, and three casual chats posted none. With the rule in the note
on `request_human_input` instead, the first task did so in two of four runs, and with
another wording there again in two of four. The runs are few.

Size in tokens, counted with o200k_base for GPT and with Anthropic's `count_tokens` for
Claude Opus 5.6:

| Text | GPT before | GPT after | Claude before | Claude after |
| --- | --- | --- | --- | --- |
| The sentence about when to ask | 40 | 76 | 53 | 100 |

Cache: nothing is rebuilt at the release. New chats get the new sentence, and a running
chat gets it with its next epoch, after a compaction.

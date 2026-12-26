# Decision cards: what the agent went on with, and why

An agent that went on before the person answered could say what it chose or why the card was
no longer needed, never both. A live agent that gave both was refused and had to drop one, so
the person who read the closed card didn't see the reason.

What the model sees differently, only where `decision_card` is loaded in a workspace with
decision cards:

- `decision_card`'s description, in the sentence on `withdraw`:
  - Before: "if you go on with something before they answer, pass chose instead and the card
    closes with that."
  - After: "if you go on with something before they answer, pass chose too and the card closes
    with that."
- `withdraw` with both `chose` and `because` is accepted. The refusal "Give because when the
  card no longer needs them, or chose when you go on with something yourself, not both" is
  gone.

`chose` alone and `because` alone work as before, with the same results. The closed card shows
the reason to the person; `list` doesn't repeat it to the agent.

Not tried with a model.

Size in tokens, counted with o200k_base for GPT and with Anthropic's `count_tokens` for
Claude Opus 5.6:

| Text | GPT before | GPT after | Claude before | Claude after |
| --- | --- | --- | --- | --- |
| The sentence on `withdraw` | 37 | 37 | 49 | 48 |
| `decision_card`, description and schema | 2,271 | 2,271 | 3,304 | 3,303 |

Cache: the description changes once, at the release that brings it, for chats that already
have the tool.

# A card where the agent suggests no

On a decision card with two buttons, the yes button was always the one that stands out,
also when the agent wrote "I suggest: no". In a walk through the live cards, a card that
advised against a purchase had its black button on the purchase. The agent had no way to
say which button it means, and the app doesn't guess from the words of the suggestion.

What the model sees differently, in `card.suggestedChoiceId` of `decision_card`:

- Before: "Starts selected."
- After: `Starts selected. To suggest the noLabel button, give "no": that button then stands out.`

`no` is accepted on a card that has a `noLabel`, with or without choices, unless a choice has
that id itself. `yes` is accepted on a card without choices and changes nothing. A `no`
without a `noLabel` is refused with "The card has no noLabel to suggest". Anything else that
is no choice is refused as before, and on a card with a `noLabel` the refusal now ends in
`, or "no" for the no button`. The buttons and swipes keep their places, and a card without
it looks as before.

Not tried with a model.

Size in tokens, counted with o200k_base for GPT and with Anthropic's `count_tokens` for
Claude Opus 5.6:

| Text | GPT before | GPT after | Claude before | Claude after |
| --- | --- | --- | --- | --- |
| The sentence | 3 | 20 | 6 | 28 |
| `decision_card`, description and schema | 2,254 | 2,271 | 3,280 | 3,304 |

`decision_card` is only paid for where a workspace turned cards on and the tool is loaded.

Cache: the schema changes once, at the release that brings it, for chats that already have
the tool.

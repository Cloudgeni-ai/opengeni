# A draft the person changed on a decision card

A decision card can carry a `draft`, the text its yes sends. The person can now change it on
the card before they answer. The agent must then use their version and not its own, and must
not take the change itself as a yes: a choice on the card can be "Don't send it".

What the model sees differently, only when the person changed the draft before a yes, a
choice or an answer in their own words. After the first two sentences of the note on the
answer ("This message answers your decision card <title> (key <key>). They answered
<how>."):

- With the yes button: "They changed the draft on the card first. This is the version they
  said yes to: use it exactly as it is, not yours: <draft as JSON>."
- With a choice: "They changed the draft on the card first. It isn't a yes to sending by
  itself: do what their choice says. Where that uses the draft, use their version exactly as
  it is, not yours: <draft as JSON>."
- In their own words: "They also changed the draft on the card, which isn't a yes by itself.
  Their version replaces yours: <draft as JSON>."

The message itself also shows the changed recipient, subject and text, between the button's
name and the person's own words, or after the words when they pressed no button.
`list` of the card tool adds `draftTheyChanged` to such an answer: the version whole while
the agent has yet to finish the card, and `true` after that.

Everything else is as before, byte for byte: an answer without a changed draft, a draft sent
back as it was, a no, and a card without a draft. No tool description, schema or instruction
changes.

Size in tokens of the whole note with the draft
`{"to":"Bea","subject":"The boat","text":"It is green."}`, counted with o200k_base for GPT
and with Anthropic's `count_tokens` for Claude Opus 5.6:

| Text | GPT before | GPT after | Claude before | Claude after |
| --- | --- | --- | --- | --- |
| The note, with the yes button | 26 | 72 | 35 | 95 |
| The note, with a choice | 24 | 83 | 33 | 114 |
| The note, in their own words | 27 | 66 | 36 | 93 |
| `draftTheyChanged` whole, in `list` | 0 | 22 | 0 | 35 |
| `draftTheyChanged: true`, in `list` | 0 | 7 | 0 | 12 |

Not tried yet with a model.

Cache: nothing already sent changes. The note comes with a new message, and `list` is a new
result; both are written once.

# Decision cards: a middle the agent draws itself

Some questions are hard to put as text and two buttons: which of ten customers to
invite, or how large a deposit to ask for. An agent can now draw the middle of a card
in HTML, and what its controls say goes along with the person's answer. No system
prompt text changes, and nothing changes for a chat whose workspace has not turned on
`decisionCardsEnabled`.

What the model sees differently, only in a top-level chat of a workspace that turned
cards on:

- `decision_card`'s `card` takes `html`: "Your own HTML fragment, shown in place of
  body. Only where words fall short: picking several of many, setting an amount, reading
  a chart, editing a text, comparing drawings. Read the visualize Skill first: same page
  and classes, but no site tools. The title and the buttons are drawn around it, so leave
  those out. It is about 320 px wide on a phone. Give each control that goes with their
  yes a name, a label and the value you suggest, and data-says where its value doesn't
  read well. body still says it all in words, for where HTML can't be drawn; a yes
  without values is a yes to body."
- `html` without `body` is refused: "Say in body what html shows, for where it can't be
  drawn".
- The person's message has what the controls say, in words, between the button and
  their own words. Its context then ends: `Sent with the answer, as they read it: Deposit:
  60,000 (40%). The controls' values: {"deposit":"40"}.`

Size in o200k_base tokens, description and schema together:

| Tool | Before | After |
| --- | --- | --- |
| `decision_card` | 2,025 | 2,192 |

Cache: the schema changes for chats that already have the tool, once, at the release
that brings it.

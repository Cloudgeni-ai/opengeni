# Drawings: styles that don't reach `<use>`, and how wide a card is on a computer

In a test with Claude Opus 5.6, an agent drew three office plans on a decision card. It
drew the room once and repeated it with `<use>`, styled by rules under the drawing's own
ID, as the visualize Skill asks. In Chrome and Firefox such rules don't match what `<use>`
draws, so the plans were black there; Safari showed them right. The three plans were also
laid out 594 px wide on a card with room for 582, so the third went below the others. The
agent had only been told how wide a card is on a phone.

What the model sees differently:

- The visualize Skill, after "Scope SVG styles to the chart class. Never target every `svg`
  in a container that also contains Lucide icons.", adds: "In Chrome and Firefox, scoped
  rules such as `.plan .wall` do not reach shapes drawn with `<use>`: set `fill` and
  `stroke` on those shapes themselves."
- `html` in `decision_card`: "It is about 320 px wide on a phone." becomes "It is about
  320 px wide on a phone and 580 px on a computer."

Not tried again with a model.

Size in tokens, counted with o200k_base for GPT and with Anthropic's `count_tokens` for
Claude Opus 5.6:

| Text | GPT before | GPT after | Claude before | Claude after |
| --- | --- | --- | --- | --- |
| The line in the visualize Skill | 25 | 62 | 37 | 100 |
| The whole visualize Skill, `SKILL.md` | 8,394 | 8,431 | 13,278 | 13,341 |
| The sentence in `html` | 11 | 18 | 14 | 23 |
| `decision_card`, description and schema | 2,247 | 2,254 | 3,271 | 3,280 |

The Skill's text is paid for only when it is read, and `decision_card` only where a
workspace turned cards on and the tool is loaded.

Cache: the schema changes once, at the release that brings it, for chats that already have
the tool. A chat that already read the Skill keeps what it read.

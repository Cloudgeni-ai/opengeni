# What a person writes when they decline a tool call

On a decision card, "Say what to change" on an approval declines the call and sends the
person's words with it. The agent read those words as the reason a call was cut off:
"Tool execution was interrupted by <words> before its result was durably recorded. The
side-effect outcome is unknown; inspect actual state before repeating the call." In two of
two live chats with Claude Opus 5.6 it doubted whose words they were, looked for the sent
email and asked again. A call made from a program lost the words, and so did a request
from `gh` or `git`.

What the model sees differently, only when a signed-in person declines with words of their
own in a workspace with decision cards:

- The result of a tool call: "This tool call was not executed. The person declined it and
  said: <words>"
- The error of a call from a program, in place of "This action was declined or is no longer
  available.": "The person declined it and said: <words>". The note about stored
  programmatic operations repeats it after the call's state.
  An error holds at most 4,096 characters, so longer words are cut there and end in
  "… [cut: the rest is too long to show here]". The chat keeps all of them.
- The note about requests from `gh` or `git`: "- Declined: <title>. Do not run the same
  command again. The person said: <words>" in place of "- Declined: <title>. Do not retry
  it."

Everything else is as before, byte for byte: a workspace without decision cards, a decline
without words, and a decline by an API key, a chat integration or an agent, whatever the
deployment lets them confirm. No tool description, schema or instruction changes.

Size in tokens with the words "Say Thursday instead.", counted with o200k_base for GPT and
with Anthropic's `count_tokens` for Claude Opus 5.6:

| Text | GPT before | GPT after | Claude before | Claude after |
| --- | --- | --- | --- | --- |
| The result of a tool call | 32 | 18 | 56 | 26 |
| The error of a call from a program | 10 | 11 | 12 | 17 |
| That call's line in the note | 42 | 53 | 48 | 65 |
| A request's line in the `gh` note | 19 | 30 | 27 | 42 |

Not tried yet with a model.

Cache: nothing already sent changes. The texts are new results and notes, written once.

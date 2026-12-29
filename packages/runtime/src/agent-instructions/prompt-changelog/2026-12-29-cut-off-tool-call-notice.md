# A reply with tool calls that was cut off

Claude's reply can end in the middle of a tool call, for example when it copies a very large patch
into one. That failed the turn. The turn now continues, and none of that reply's calls run: each
keeps its id and name, its arguments are replaced with `{"_cut_off":true}`, and its result is:

> Not run: your reply was cut off, so none of its calls ran. Make them again, with less in each
> reply.

The model sees this only after a cut-off. After three among the last ten replies with tool
calls, the turn ends with a message to the person, which stays in the chat's history:

> Opengeni stopped this turn because 3 of the model's replies were cut off, so none of their tool
> calls ran. Ask for the work in smaller parts.

No system prompt or tool description changes.

Not tried with a model.

Size in tokens, counted with o200k_base for GPT. Claude's was not counted.

| Text, only after a cut-off | GPT |
| --- | --- |
| the arguments, per call | 7 |
| the result, per call | 26 |
| the message that ends the turn | 34 |

Cache: ordinary requests are unchanged byte for byte. The calls and their results are appended after
everything already sent, and replay the same on every later request.

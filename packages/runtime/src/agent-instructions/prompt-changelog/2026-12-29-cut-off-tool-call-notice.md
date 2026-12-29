# A tool call that was cut off before it was complete

Claude's response can end in the middle of a tool call, for example when it copies a very large
patch into one. That failed the turn. The turn now continues: the call keeps its id and name, its
unfinished arguments are replaced with `{"_cut_off":true}`, the tool does not run, and the call's
result is:

> Not run: this call was cut off before it was complete. Do the work in smaller parts.

The model sees this only after a cut-off. After three among the last ten responses with tool
calls, the turn ends with a message to the person, which stays in the chat's history:

> Opengeni stopped this turn because the model was cut off 3 times while writing a call to the
> exec command tool. Those calls did not run. Ask for the work in smaller parts.

No system prompt or tool description changes.

Not tried with a model.

Size in tokens, counted with o200k_base for GPT. Claude's was not counted.

| Text, only after a cut-off | GPT |
| --- | --- |
| the arguments | 7 |
| the result | 20 |
| the message that ends the turn | 39 |

Cache: ordinary requests are unchanged byte for byte. The call and its result are appended after
everything already sent, and replay the same on every later request.

# How to change an attached file

The notice about a turn's attached files no longer calls them read-only. It says why to copy one
instead. The rest of the notice, the system prompt and the tool descriptions don't change.

| Before | Now |
| --- | --- |
| `Attached files are read-only; copy one before modifying it.` | `Copy an attached file before changing it; changes to the original can be overwritten.` |

Every model reads it in a turn with an attached file, in a managed sandbox and on a Connected
Machine alike. It is true in both: when an attached file is delivered again, for example to a
sandbox that was replaced or from another chat on the same machine, a file with other content at its
path is replaced. The old sentence stops being true on a Connected Machine that downloads the file
itself, where it is an ordinary file. The shell command that delivers files elsewhere still marks
them read-only.

Size in tokens:

| Text | GPT (o200k_base), before | now | Claude Opus 5.6, before | now |
| --- | --- | --- | --- | --- |
| The sentence | 12 | 16 | 18 | 24 |
| All three sentences about attached files | 42 | 46 | 60 | 66 |

Prompt cache: the notice is at the end of the turn's own input and is stored with it. Notices
already sent are replayed as they were. If a turn starts again on a version with the new sentence,
its new notice follows the old one.

Not tried with a model.

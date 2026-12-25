# Secret texts match where a save goes

Saves to Only me follow the vault the person chose, but several texts still
described the time before that. One told agents to put a login in a workspace
vault when a password manager needed reconnecting, which shares it with
everyone there. No system prompt text or schema changes.

What the model sees differently:

- `secret_save`'s description says "throwaway, only for this task" for the task
  vault, so that anything needed later goes to Only me.
- The refusal when the chosen vault can't be used adds that a secret everyone
  in the workspace may use can be saved with `saveTo: "workspace"`.
- The `secrets` and `opengeni-client` Skills say that Only me saves and secret
  questions go to the chosen vault, and that an agent asks before it puts
  someone's own login in a workspace vault. They reach the model only when read.
- Moving or copying an item with a file to a vault that can't hold files used
  to suggest a workspace vault. It now says that the item stays where it is.

| Text, in tokens | GPT | Claude Opus 5.6 |
| --- | --- | --- |
| `secret_save` description | 144 to 149 | 191 to 198 |
| Refusal, with the workspace reason | 78 to 99 | 112 to 145 |
| `secrets` SKILL.md | 1,009 to 1,009 | 1,536 to 1,534 |
| `secrets` ask-card.md | 959 to 973 | 1,275 to 1,294 |
| `secrets` troubleshooting.md | 1,274 to 1,349 | 1,884 to 1,981 |
| Refusal of an item with a file | 15 to 14 | 25 to 20 |
| `opengeni-client` tools-and-auth.md | 2,839 to 2,853 | 4,603 to 4,623 |

Cache: a chat whose prompt epoch lists its tools keeps the earlier description
until its next epoch, because the parameters keep their shape. A chat that
knows either Skill gets the usual appended item that it was updated. Nothing
already sent changes.

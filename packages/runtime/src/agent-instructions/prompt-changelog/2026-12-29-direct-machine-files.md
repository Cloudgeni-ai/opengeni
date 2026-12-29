# Files a machine moves itself

A Connected Machine with agent 0.1.185 or newer moves files itself, straight between it and
storage. Only the words for a failed file change, and only on such a machine. No system prompt
text, tool description, notice or result of a successful call changes.

The reason in the notice about attached files that could not be copied, after
`- <name> (fileId=<id>): `:

| When | Before | Now |
| --- | --- | --- |
| Any file on Windows | `Files can't be copied to a Windows machine yet` | The file is copied, so there is no notice |
| Storage refuses the file | `Sandbox file resource download <id> failed with exit code 22:` and curl's own error | `storage refused it (status 403)` |
| Storage can't be reached | The same with curl's exit code and error | `the machine could not reach storage. Try again.` |
| Anything else, such as a full disk | The same with the shell's error | The agent's reason, such as `write <path>: <the system's error>` |

The error of `sandbox_file_publish`, and of saving a browser download into the workspace:

| When | Before | Now |
| --- | --- | --- |
| Storage refuses the file | `Workspace file upload is temporarily unavailable.` | `The file could not be uploaded: storage refused it (status 403)` |
| Storage can't be reached | `The sandbox could not reach storage within 30 seconds, so the file transfer was ended; nothing was saved. Try again.` | `The file could not be uploaded: the machine could not reach storage. Try again.` |
| The file can't be read | `Workspace file digest is temporarily unavailable.` | `The file could not be read: <the agent's reason>` |
| The file can't be saved | `Workspace file import is temporarily unavailable.` | `The file could not be saved: <the agent's reason>` |

The words for a file that is missing, changed, outside the workspace or already there are the same
as before. A signed address is never part of a reason.

Size in tokens:

| Text | GPT (o200k_base), before | now | Claude Opus 5.6, before | now |
| --- | --- | --- | --- | --- |
| Reason in the notice, storage refuses | 50 | 8 | 63 | 10 |
| Publish error, storage refuses | 7 | 15 | 17 | 20 |
| Publish error, storage can't be reached | 25 | 17 | 40 | 24 |

Prompt cache: the notice is at the end of the turn's own input and the errors are tool results.
Nothing an earlier request sent changes.

Not tried with a model.

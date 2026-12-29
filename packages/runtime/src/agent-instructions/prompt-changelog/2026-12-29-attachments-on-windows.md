# Attached files that could not be copied

The notice about an attached file that could not be copied now gives its file ID and how to
download it. The file is no longer also listed under "Attached files are available in the
sandbox:", and that list is left out if it would be empty. No system prompt text and no tool
description changes.

The model reads it only in a turn where a file could not be copied. On a Connected Machine that
runs Windows that is every attached file, with the reason
`Files can't be copied to a Windows machine yet`.

Before:

```
The following attached files could not be loaded into the sandbox and are unavailable this turn:
- <name> (<reason>)
Continue without them or tell the user.
```

Now:

```
These attached files could not be copied into the sandbox and are not in their mountDirectory:
- <name> (fileId=<id>): <reason>
If you need one, call files__files_get_download_url with its fileId and download it with the shell, or tell the user.
```

The old notice told the model to give up on a file it can download itself, while the list said
the same file was there.

Size in tokens, counted with the Windows reason in both versions:

| Text | GPT (o200k_base), before | now | Claude Opus 5.6, before | now |
| --- | --- | --- | --- | --- |
| Whole notice with one file | 39 | 84 | 66 | 118 |
| Each file's line | 14 | 37 | 26 | 55 |
| The Windows reason alone | - | 9 | - | 16 |

Each file that failed also saves its entry in the list of available files, which is not counted
here.

Prompt cache: the notice is at the end of the turn's own input. Nothing an earlier request sent
changes.

Not tried with a model.

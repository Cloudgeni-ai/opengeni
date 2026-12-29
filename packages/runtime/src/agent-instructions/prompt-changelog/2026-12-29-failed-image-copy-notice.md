# A generated image that could not be copied into the sandbox

The result of `generate_image` always named a `sandboxPath`, also when copying the image there
had failed. The agent then looked for a file that wasn't there. The receipt now has a `notice` as
well, only when a copy was tried and failed:

> The image could not be copied into the sandbox and is not at its sandboxPath. If you need the
> file, call files__files_get_download_url with its artifactId as the fileId and download it with
> the shell.

An image made by the provider's own tool has the same words as the last line of its fact. A
sandbox that has not started yet gets the image when it does, so nothing is said then.

No system prompt or tool description changes, and a copied image gives the same bytes as before.

Not tried with a model.

Size in tokens, counted with o200k_base for GPT and with Anthropic's `count_tokens` for
Claude Opus 5.6:

| Text, only after a failed copy | GPT | Claude |
| --- | --- | --- |
| `notice` in the receipt, as JSON | 48 | 66 |
| the line in the provider tool's fact | 45 | 60 |

Cache: the notice is part of a new result. A result that has been sent never changes, whatever a
later copy of the same image does.

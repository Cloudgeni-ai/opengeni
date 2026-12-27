# `run_on`: very long output is shortened instead of failing

A `run_on` result that took over 8 MiB failed on the way to the agent, although the command
had run, and the agent wasn't told so. The API process held all of the output first.

What the model sees differently, only for a result over 8 MiB:

- `exec`: the usual result, with its exit code. `stdout` and `stderr` that are each over
  10,000 tokens by `exec_command`'s count (40,000 bytes) keep their start and end with
  `exec_command`'s markers: "Total output lines: N" first, and "...N tokens truncated..." in
  place of the middle.
  - Before: the call failed with "MCP response exceeds the 8388608-byte safety limit". From
    about 1 GiB it failed with "Out of memory", or with `ok: false` and "Cannot create a
    string longer than 2147483647 characters".
- `read`: `ok: false` with this `reason`:
  - Before: the same failures as above.
  - After: "The file is too large for run_on to return (a result holds at most 8 MiB), so
    none of it is shown. Read the part you need with an exec op."

A result up to 8 MiB is the same byte for byte. The tool's description and schema don't change,
so nothing already sent to a provider does either.

Not tried with a model.

Size in tokens, counted with o200k_base for GPT and with Anthropic's `count_tokens` for
Claude Opus 5.6:

| Text | GPT | Claude |
| --- | --- | --- |
| The error before | 12 | 20 |
| The `reason` for a file | 38 | 45 |
| One shortened stream of made-up log lines | 12,240 | 14,698 |

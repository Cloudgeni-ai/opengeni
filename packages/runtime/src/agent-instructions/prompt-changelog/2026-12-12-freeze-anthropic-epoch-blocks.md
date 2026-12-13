# Preserve Claude system blocks across requests

Instruction text delta: 0 bytes. Claude Messages repeats the epoch's one or
two instruction blocks instead of looking for a matching prefix among prompts
rendered by the current worker. No instruction sentences or history items
change. An older epoch with no recorded split adopts its layout once, as
described in `docs/prompt-epochs.md`.

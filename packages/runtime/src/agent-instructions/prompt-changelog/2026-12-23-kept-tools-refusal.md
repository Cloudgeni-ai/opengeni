# A tool the chat lost stays listed, and a call to it is refused

A function tool that leaves in the middle of a prompt epoch used to leave the
tool list, which rewrote the start of the prompt and lost the whole cached
conversation. It now stays listed, byte for byte, until the next epoch. A call
to it runs nothing and returns:

`<tool> is not available in this chat right now, so nothing was run. Continue without it or use another tool.`

The result is a new item of 102 bytes plus the tool's name, only when the model
calls such a tool. No system prompt sentence or tool definition changes.

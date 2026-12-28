# An edited email: the result says what the person changed

In a workspace with `decisionCardsEnabled`, a person can change an email before
approving it, and their version goes out. The agent's own call stays as it was
in the history, so without a word it would believe its own text was sent. No
system prompt text, tool description or schema changes.

What the model sees differently, only when the person changed something: the
result of `send_message`, `send_draft`, `create_draft` or `update_draft` on
Gmail, also when Gmail refused it, carries `changedByPerson`: one note and the
fields they changed (`to`, `cc`, `bcc`, `subject`, `body`), as they stood on the
card. A secret reference stays a reference.

> The person edited this email before approving it. Their version of these
> fields replaced yours; use it if you write this email again.

Size: 0 tokens for an email approved as it was. For an edited one, the note (150
bytes) plus the changed fields.

Cache: a new tool result at the end of the conversation. Nothing already sent
changes.

# An automation on a source only its owner sees is Only me

An automation that listens to an event source only its owner sees (their
mailbox, "This workspace", a private webhook) is now Only me unless the call
says `visibility: "workspace"`. An agent that isn't told would describe the
automation as shared, or share it to get past a refusal, so:

- The `event-triggers` Skill, under "Standing automations", gains one
  paragraph: "An automation on a source only the user sees, such as their
  Gmail, is Only me unless you pass `visibility: "workspace"`. Pass it only when
  the user wants the whole workspace to see the automation and its chats."
- The receipts of `scheduled_tasks_create` and `scheduled_tasks_update` carry
  `"facts": {"visibility": "private"}` when the saved automation is Only me, and
  `scheduled_tasks_list` and `scheduled_tasks_get` carry
  `"visibility": "private"` on it. A shared one reads as before.
- Where the person can't have Only me automations, `scheduled_tasks_create` and
  `scheduled_tasks_update` are refused: "Only its owner can see "<source>", so
  an automation that listens to it is Only me, and they can't have Only me
  automations in this workspace. If they agree to share the automation and its
  chats with everyone in the workspace, send visibility "workspace"."
  `session_links_add` with `wakeWhen` adds "The link was added without a wake."

No tool description, tool input or system prompt changes. Not tried with a
model.

| Text | Bytes before | Bytes after | GPT tokens (o200k_base) |
| --- | --- | --- | --- |
| `event-triggers` Skill | 8,406 | 8,618 | 2,188 to 2,236 |
| An Only me automation's receipt | 0 | 32 | 0 to 7 |
| An Only me automation in a list | 0 | 22 | 0 to 5 |
| The refusal (source "My mail") | 0 | 253 | 0 to 53 |

Cache: nothing an earlier request sent changes, and tool lists are the same.

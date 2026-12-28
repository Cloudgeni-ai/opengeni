# Tasks between chats: `task_set` and `task_read`

Two tools for work that chats give each other (`docs/design/agent-tasks.md`), only in
workspaces that set `agentTasksEnabled`, and there in every chat that has goals. No system
prompt text is added, and a chat in any other workspace gets the same request as before.

What the model sees is in the design, under "What agents read", and a test holds the tools
to it.

In the same workspaces `session_create` has a `task` field, and `initialMessage` is no longer
required there. A chat it starts on a task that exists has "Do task #128: " and the title as
its first message.

Not tried with a model.

Size in tokens, counted with o200k_base for GPT and with Anthropic's `count_tokens` for
Claude Opus 5.6:

| Text | GPT | Claude |
| --- | --- | --- |
| `task_set`, description and schema | 461 | 699 |
| `task_read`, description and schema | 136 | 218 |
| `task` on `session_create` | 36 | 62 |

Cache: both are in the first request of a new chat. A chat already going finds them through
tool search, so its cached prefix stays, until the first turn after a compaction.

# A tool says which arguments it ignored, and sessions_list reaches other workspaces

An argument a first-party tool does not have used to be dropped without a word.
An agent that passed `workspaceId` to `sessions_list` read its own workspace's
chats as the other workspace's. A result now ends with one more text block when
names were dropped, at most five and names only:

`Ignored, not arguments of this tool: <names>.`

It is 38 bytes plus the names, only in results that need it. A `workspaceId`
naming another workspace, on a tool that works only in its own, runs nothing and
returns:

`<tool> works only in this workspace and has no workspaceId argument, so nothing was run.`

`admin_actions_search`, `admin_action_describe` and `admin_action_call` do reach
other workspaces, so they return instead:

`<tool> has no workspaceId argument, so nothing was run. Name the workspace in admin_action_call's pathParameters.workspaceId.`

`sessions_list` gains the optional argument `workspaceId` (352 bytes, 136
o200k_base tokens): "Another workspace's id, from a chat link there: lists its
chats. Needs full access. Omit for this workspace." A live chat keeps the
definition it already sent until its next prompt epoch, so its cached prefix
does not change. No system prompt sentence changes.

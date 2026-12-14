---
"@opengeni/contracts": patch
"@opengeni/core": patch
---

Attach the GitHub repositories a person's message names (a github.com URL or `owner/repo`) to the chat for that turn, when the workspace's GitHub App covers them. The person naming a repository is their consent, so no approval card is shown. A repository the app doesn't cover, or an ambiguous name, attaches nothing.

- A bare `owner/repo` inside code (fenced or inline) or a quoted line attaches nothing; a full link there still does.
- Only the person's own messages attach. Agents, schedules, triggers, API keys, outside agents connected over MCP, delegated tokens, and Slack reactions or message shortcuts on someone else's message attach nothing.
- A repository removed from the chat earlier is not attached again by being named.
- `/tree/` branch lookups run in parallel and stop being waited for after 5 seconds; the message is then sent without them.

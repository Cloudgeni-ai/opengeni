---
"@opengeni/contracts": patch
"@opengeni/core": patch
"@opengeni/github": patch
"@opengeni/react": patch
---

Attach the GitHub repositories a person's message names (a github.com URL or `owner/repo`) to the chat for that turn, when the workspace's GitHub App covers them. The person naming a repository is their consent, so no approval card is shown. A repository the app doesn't cover, or an ambiguous name, attaches nothing.

- A bare `owner/repo` inside code (fenced or inline) or a quoted line attaches nothing; a full link there still does.
- Only the person's own messages attach. Agents, schedules, triggers, API keys, outside agents connected over MCP, delegated tokens, and Slack reactions or message shortcuts on someone else's message attach nothing.
- A repository removed from the chat earlier is not attached again by being named.
- A `/tree/` link's branch is looked up by name (so a branch on any page is found), in parallel with other links. A link whose branch can't be found, or whose lookup is still running when the 5-second send limit is reached, attaches nothing rather than another branch.
- `GitHubAppApiPort` gains an optional `findRepositoryBranch`, and `@opengeni/github` exports `findGitHubAppRepositoryBranch`.
- `@opengeni/react`: the web app shows a chip above each of the person's messages for the repositories that message attached. Embeds are unchanged by default: the `messageRepositories` feature switch (`SessionUiFeatureOverrides`) defaults to off in the `embed` preset, and `MessageTimeline` and `SessionConversation` show chips only with `showMessageRepositories`.

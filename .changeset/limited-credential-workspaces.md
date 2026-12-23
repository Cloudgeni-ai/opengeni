---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/db": patch
---

API keys and connected agents limited to selected workspaces now stay inside them on organization routes too: webhooks, credential providers, connectors, model connection access, organization vaults, the Slack and Teams bots' reach, API keys, service accounts, members, workspace administration, budgets, Console and tool servers. Saving organization Skills and documents needs a credential for every workspace. A chat message sent with a limited credential gets no organization administration in app actions. It never turns on app-action changes, and a limited organization key can't change an external user's membership. Otherwise, credentials for every workspace and signed-in people are unchanged. Three changes apply to every caller: moving a shared connection's token endpoint needs a new credential, removing an organization's 1Password connection through the general connection route needs organization administration and `secrets:write`, and revoking a workspace API key that doesn't exist answers 404.

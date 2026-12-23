---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/db": patch
---

API keys and connected agents limited to selected workspaces now stay inside them on organization routes too: webhooks, credential providers, connectors, model connection access, organization vaults, the Slack and Teams bots' reach, API keys, service accounts, members, workspace administration, budgets, Console and tool servers. Saving organization Skills and documents needs a credential for every workspace. A chat message sent with a limited credential gets no organization administration in app actions. Credentials for every workspace and signed-in people are unchanged. Moving a shared connection's token endpoint needs a new credential, and revoking a workspace API key that doesn't exist answers 404.

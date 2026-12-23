---
"@opengeni/api-router": patch
"@opengeni/core": patch
"@opengeni/db": patch
---

API keys and connected agents limited to selected workspaces now stay inside them on organization routes too: webhooks, credential providers, organization API keys, workspace administration, budgets, Console and tool servers. Credentials for every workspace and signed-in people are unchanged. Moving a shared connection's token endpoint needs a new credential, and revoking a workspace API key that doesn't exist answers 404.

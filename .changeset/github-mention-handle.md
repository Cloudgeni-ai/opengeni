---
"@opengeni/contracts": minor
"@opengeni/sdk": minor
"@opengeni/react": patch
---

An agent's pull request mention trigger now says what to write. GitHub neither suggests nor links a GitHub App's handle after `@`, so people typed the product name or the agent's name and nothing started. `GET /v1/workspaces/:workspaceId/github/app` returns the handle as `mentionHandle` (`@<app slug>`, also in platform-managed deployments, null when the App is not configured), and the agent pages use it: "When someone mentions @opengeni-ai on a pull request", with "and says “PR reviewer”" when the trigger also needs the agent's name. A ready-made agent's own mention trigger now shows the hint before it is turned on, too.

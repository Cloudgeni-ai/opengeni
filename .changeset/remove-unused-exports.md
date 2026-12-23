---
"@opengeni/antigravity-subscription": minor
"@opengeni/artifact-tool": minor
"@opengeni/capabilities": minor
"@opengeni/codex": minor
"@opengeni/config": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/documents": minor
"@opengeni/events": minor
"@opengeni/github": minor
"@opengeni/observability": minor
"@opengeni/orchestrator": minor
"@opengeni/runtime": minor
"@opengeni/storage": minor
"@opengeni/subscriptions": minor
"@opengeni/vaults": minor
"@opengeni/vaults-onepassword": minor
---

These packages no longer export names that nothing in Opengeni used. `@opengeni/sdk` and `@opengeni/react` are unchanged. If an import breaks after the upgrade, the name was unused here and has no replacement unless one is given below.

Some of the removed names were marked as deprecated or kept for compatibility:

- `@opengeni/config`: `productShortLabelForModelId`; show the model's full `label`.
- `@opengeni/contracts`: `SESSION_ADMIN_ACCESS_TOOL_NAMES` and `SESSION_ADMIN_ACCESS_TOOL_NAME_SET`, now `SESSION_APP_ACTION_TOOL_NAMES` and `SESSION_APP_ACTION_TOOL_NAME_SET`; `SubscriptionReconnectAccount`, now `SubscriptionWaitAccount`; `RetainedOutputAvailableEvidence`, now `RetainedArtifactReference`; `DEFAULT_FREE_SITE_LIMITS`, now `DEFAULT_SITE_LIMITS`; `OPENGENI_SLACK_BOT_FORBIDDEN_SCOPES`, now `evaluateOpenGeniSlackBotScopes`; and `AGENT_AUTHORED_DURABLE_TEXT_STYLE`.
- `@opengeni/db`: `listEntraSsoJoinActorCandidates`, now `listOrganizationJoinActorCandidates`; `MEMORY_ACTIVE_RECORD_CAP`, now `MEMORY_VISIBLE_RECORD_CAP`; `DATABASE_CREDENTIAL_STALE_FAILURE_GRACE_MS`, which was 0 and unused; and `upsertWorkspaceVercelAiGatewayConnection` and `rotateWorkspaceVercelAiGatewayConnection`.
- `@opengeni/runtime`: `appendGenesisTitleDirective`.

The other removed names, by package:

- `@opengeni/db` (about 155): the older knowledge memory, memory governance, company knowledge write, scheduled Slack message and model call credit hold functions with their types, and single unused queries.
- `@opengeni/contracts` (about 77) and `@opengeni/core` (19): unused constants, input types and helpers, including the company profile admin router and the memory functions that published to Slack.
- `@opengeni/runtime` (15), `@opengeni/subscriptions` (7, the provider adapter types that were never implemented), `@opengeni/artifact-tool` (5), `@opengeni/config` (3), and one or two each from the rest.

---
"@opengeni/contracts": patch
"@opengeni/db": patch
"@opengeni/subscriptions": patch
---

`@opengeni/contracts/subscription-capacity-wait` keeps exporting `SubscriptionPlacementWaitReason`, and the `WaitReason` of `@opengeni/subscriptions` is now that type, so placement can only wait for a published reason. The reasons themselves are unchanged.

These deprecated names stay exported, unchanged and still deprecated, rather than being removed with the other unused names:

- `@opengeni/contracts`: `SESSION_ADMIN_ACCESS_TOOL_NAMES`, `SESSION_ADMIN_ACCESS_TOOL_NAME_SET`, `SubscriptionReconnectAccount`, `RetainedOutputAvailableEvidence`, `DEFAULT_FREE_SITE_LIMITS`, `OPENGENI_SLACK_BOT_FORBIDDEN_SCOPES` and `AGENT_AUTHORED_DURABLE_TEXT_STYLE`.
- `@opengeni/db`: `listEntraSsoJoinActorCandidates` and `MEMORY_ACTIVE_RECORD_CAP`.

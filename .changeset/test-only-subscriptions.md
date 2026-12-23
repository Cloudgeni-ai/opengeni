---
"@opengeni/codex": minor
"@opengeni/config": minor
"@opengeni/contracts": minor
"@opengeni/db": minor
"@opengeni/xai-subscription": minor
---

Removes subscription code that nothing in the product called any more, left from before all providers shared one subscription core:

- `@opengeni/codex`: `codexPlanEntitlementLost`, `codexPlanIsUpgrade`.
- `@opengeni/config`: `claudeSubscriptionCapacity`, `emptyClaudeUsage`, `mergeClaudeUsage`. The shared core works out Claude capacity from the stored quota.
- `@opengeni/contracts`: `readCodexFleetReplayRecordV1`, `replayCodexFleetDecisionV1`, `CodexFleetReplayVerdictV1`. `evaluateCodexFleetDecisionV1` still recomputes a recorded decision.
- `@opengeni/db`: `CODEX_PLAN_ENTITLEMENT_MAX_MODELS`, `codexPlanPreviouslyExcludedModel`, `mergeCodexPlanEntitlementExclusion`, `readCodexPlanEntitlementExclusion`, `fetchCodexUsageForAccount`, `recheckCodexCredentialPlan`, `CodexCredentialPlanRecheck`, `withSubscriptionCorePlacementWorld` (use `withSubscriptionCoreProviderPlacementWorld`), `recordSubscriptionCoreCodexUsageObservation` (use `subscriptionCoreOperations(…).recordSubscriptionCoreUsageObservation`), `reserveSubscriptionCoreCodexTurnCredentialRequest`, `getSubscriptionCoreCodexCapacityWaitForSession` (use `getSubscriptionCoreCapacityWaitForSession`), `countSubscriptionCoreTurnRefusalsAcrossProviders`, `assertSubscriptionOperationLeaseCurrent`, `receiverCodexSubscriptionAuthorityV2InTransaction`, and the unused capacity waiter reads and writes `upsertSubscriptionCapacityWaiter`, `wakeSubscriptionCapacityWaiter`, `observeSubscriptionCapacityWaiterWake` and `listDueSubscriptionCapacityWaiters` with their types.
- `@opengeni/xai-subscription`: `fetchXaiVerifiedIdentity`, `generateXaiSubscriptionVideo`, `XaiGeneratedVideo`, `XAI_USERINFO_URL` and the three `XAI_VIDEO_…` timing constants.

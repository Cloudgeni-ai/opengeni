---
"@opengeni/db": minor
"@opengeni/orchestrator": minor
---

Removes database functions that nothing in the product called any more; only tests did:

- `@opengeni/db`, sandboxes and machines: `reArmDrainingLease` (`acquireLease` re-arms a draining sandbox), `heartbeatLeaseHolder` (use `heartbeatLeaseHolderStatus`), `revokeEnrollmentByGeneration`, `setEnrollmentWentOffline`, `lockLiveNativeOriginalOriginTx` with its types, `countSessionsUsingRig`, `deleteRigIfNoActiveSessions` (use `revokeScopedRig`), `getRigVersionHealth`.
- `@opengeni/db`, chats and scheduled tasks: `getLatestRunState`, `updateSessionGoal`, `getWorkspaceInstructionPolicyBaseline`, `insertRecording`, `getSessionRecording`, `abandonRecordingForTurnAttempt` and the `SessionRecording…` types, `appendSessionRealtimeOutboundInTransaction` with its types, `countSessionRecoveryBacklog` (use `summarizeSessionRecoveryBacklog`), `orphanedResultRowIndicesForRepair`, `getSessionSpawnDenialByIdempotencyKey`, `requireScheduledTask`, `updateScheduledTaskRun`, `readScheduledTaskClockRevision`, `requireScheduledTaskTargetInTransaction`, `ScheduledTaskTargetConflictError`.
- `@opengeni/db`, files, Sites and connections: `getWorkspaceScreenshotQuota`, `markFileUploadFailed`, `settleBrowserDownloadSaveFailure`, `getImageGenerationOperation`, `markVideoGenerationAccepted` (use `markVideoGenerationAcceptedInTransaction`), `recordSitePlatformUsage` (use `recordSitePlatformUsageInTransaction`), `setSiteSqlEnabled`, `upsertProviderVaultItems`, `bindGitHubInstallationRepositories` (use `bindAuthorizedGitHubInstallationRepositories`), `listGitHubInstallationsForWorkspace`.
- `@opengeni/db`, Slack, Teams, agents and organizations: `saveSlackBotUserLink`, `getSlackBotDeleteOperation`, `getSlackUserLinkAccessRequestForSubject`, `deleteSlackUserDmRoute`, `saveSlackInteractionInboxReactionCheckpoint`, `readTeamsRoutePrompt` with its type, `deleteAgentSlackInstall`, `orgAgentReachableInWorkspace`, `ensureOrganizationUserSetupIntent`, `createOrganizationSharedWorkspace`.
- `@opengeni/orchestrator`: `compareAndSetScheduledTaskOwner` (use `saveScheduledTaskOrchestration`).

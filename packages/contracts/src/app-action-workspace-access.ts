import { ACTION_CATALOG } from "./app-action-catalog.gen";
import type { ActionCatalogEntry } from "./app-action-catalog-types";
import {
  appActionBodyFills,
  appActionCallCarriesSecrets,
  appActionChangesState,
  appActionNeedsConfirmation,
  type AppActionTargets,
  appActionTargetLabel,
  findAppAction,
} from "./app-actions";

/* ----------------------------------------------------------------------------
   Full access in one workspace: what a chat with it does at once, and what the
   person still allows one call at a time. The API decides with this on every
   call; the worker uses it only to know when to show the person a card.

   Every change inside a workspace is named in one of the lists below. One that
   isn't asks, and a test fails until somebody has chosen.
   -------------------------------------------------------------------------- */

/** Why a call asks in a chat with full access in its workspace. */
export type WorkspaceAccessAskReason =
  | "outside"
  | "access"
  | "secret"
  | "connected_app"
  | "person_or_organization"
  | "approval"
  | "delete_workspace"
  | "unclassified";

/** A record an action changes, which may belong to the organization or a person instead. */
export type WorkspaceAccessRecord = {
  kind: "rig" | "agent" | "knowledge" | "document" | "skill" | "vault";
  id: string;
};

/**
 * With a `record` the call asks unless the server finds that the record is the
 * workspace's own (`settledWorkspaceAccess`): the call alone doesn't say.
 */
export type WorkspaceAccessDecision =
  | { runs: true }
  | { runs: false; reason: WorkspaceAccessAskReason; record?: WorkspaceAccessRecord };

/** Changes that stay inside the workspace and run at once. */
export const WORKSPACE_ACCESS_RUNS: ReadonlySet<string> = new Set([
  "DELETE /v1/workspaces/:workspaceId/connections/:connectionId/1password",
  "DELETE /v1/workspaces/:workspaceId/end-users/:externalUserId/tool-credentials/:toolServerKey",
  "DELETE /v1/workspaces/:workspaceId/integrations/slack/user-links/:slackUserId",
  "DELETE /v1/workspaces/:workspaceId/integrations/teams/bot",
  "DELETE /v1/workspaces/:workspaceId/integrations/teams/link",
  "DELETE /v1/workspaces/:workspaceId/published-artifacts/:artifactId/publication",
  "DELETE /v1/workspaces/:workspaceId/published-artifacts/:artifactId/syncs/:syncId/subscription",
  "DELETE /v1/workspaces/:workspaceId/published-artifacts/:siteId/session-access/:sessionId",
  "DELETE /v1/workspaces/:workspaceId/vaults/:vaultId",
  "DELETE /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId",
  "PATCH /v1/workspaces/:workspaceId/codex/source",
  "PATCH /v1/workspaces/:workspaceId/published-artifacts/:artifactId/publication/reports/:reportId",
  "POST /v1/workspaces/:workspaceId/chat/completions",
  "POST /v1/workspaces/:workspaceId/cloud-identities/:cloud/:identityId/verify",
  "POST /v1/workspaces/:workspaceId/cloud-identities/:cloud/verify",
  "POST /v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey/pause",
  "POST /v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey/resume",
  "POST /v1/workspaces/:workspaceId/learning/revisions",
  "POST /v1/workspaces/:workspaceId/learning/rollback",
  "POST /v1/workspaces/:workspaceId/published-artifacts/:artifactId/files",
  "POST /v1/workspaces/:workspaceId/published-artifacts/:artifactId/publication/fixes",
  "POST /v1/workspaces/:workspaceId/published-artifacts/:artifactId/publication/takedown",
  "POST /v1/workspaces/:workspaceId/published-artifacts/:artifactId/server",
  "POST /v1/workspaces/:workspaceId/published-artifacts/uploads",
  "POST /v1/workspaces/:workspaceId/rigs/:rigId/versions",
  "POST /v1/workspaces/:workspaceId/sessions/:sessionId/fs/read-workspace",
  "POST /v1/workspaces/:workspaceId/sessions/:sessionId/viewers/:viewerId/revoke",
  "POST /v1/workspaces/:workspaceId/tools/manifest",
  "POST /v1/workspaces/:workspaceId/tools/resolve",
  "POST /v1/workspaces/:workspaceId/tools/site-allowances/reset",
  "POST /v1/workspaces/:workspaceId/vault-providers/connections/:connectionId/verify",
  "POST /v1/workspaces/:workspaceId/vaults",
  "POST /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId/approval/grants/:grantId/revoke",
  "POST /v1/workspaces/:workspaceId/vaults/:vaultId/sync",
  "PUT /v1/workspaces/:workspaceId/published-artifacts/:artifactId/syncs/:syncId/subscription",
  "acknowledgeStream",
  "actInBrowser",
  "actInComputer",
  "activateCodexRealtimeConnection",
  "activateRigVersion",
  "addDocument",
  "addSessionLink",
  "adoptBrowserSessionWorkingCopy",
  "advanceExternalBrowserAuthRun",
  "answerAgentCall",
  "appendArchivedSessionEvents",
  "archiveEditableArtifact",
  "archiveKnowledgeEntry",
  "beginFileUpload",
  "beginSessionRealtime",
  "callNativeComputerTool",
  "cancelSessionBackgroundCommand",
  "cancelSlackUserLinkAccess",
  "clearCodexAppsAccount",
  "clearSessionContext",
  "closeBrowserTarget",
  "codexDisconnect",
  "compactSessionContext",
  "completeFileUpload",
  "continueSessionWaitingWork",
  "controlSession",
  "correctPreferenceRegistry",
  "createAgent",
  "createAgentFromTemplate",
  "createAppSync",
  "createAutomationTemplate",
  "createBotTemplate",
  "createBrowserIdentity",
  "createBrowserSession",
  "createChannel",
  "createComputerSession",
  "createDocumentBase",
  "createDocumentOriginalFileDownloadUrl",
  "createEditableArtifact",
  "createEditableArtifactMaterialization",
  "createFeedback",
  "createFileDownloadUrl",
  "createInteractionIntervention",
  "createKnowledgeDrop",
  "createKnowledgeFileDownloadUrl",
  "createNetworkRoute",
  "createOfficeWorkbookTicket",
  "createPreferenceRegistryProposal",
  "createRig",
  "createScheduledTask",
  "createSession",
  "createVideoArtifactPlaybackSource",
  "createWorkspaceArtifact",
  "createWorkspaceArtifactLiveTicket",
  "createWorkspaceClaudeCustomModel",
  "createWorkspaceGatewayCustomModel",
  "createWorkspaceInstructionPolicyDraft",
  "createWorkspaceInstructionPolicyOnboardingProposal",
  "createWorkspaceOpenRouterCustomModel",
  "createWorkspaceOpperCustomModel",
  "deactivatePreferenceRegistry",
  "declineAgentCall",
  "defineSiteDataCollection",
  "defineSiteSqlQuery",
  "deleteAgent",
  "deleteAgentSlackAvailability",
  "deleteApiKey",
  "deleteAppSync",
  "deleteAppWebhook",
  "deleteAutomationTemplate",
  "deleteBotTemplate",
  "deleteChannel",
  "deleteCustomApiOAuthApp",
  "deleteCustomMcpServer",
  "deleteDocument",
  "deleteEventSource",
  "deleteFile",
  "deleteGoal",
  "deleteOpenGeniSlackAgent",
  "deleteQueueItem",
  "deleteRig",
  "deleteScheduledTask",
  "deleteSession",
  "deleteSiteDataCollection",
  "deleteSiteDataFile",
  "deleteSiteSqlQuery",
  "deleteWorkspaceAwsRole",
  "deleteWorkspaceClaudeCustomModel",
  "deleteWorkspaceCloudIdentity",
  "deleteWorkspaceCredentialProvider",
  "deleteWorkspaceGatewayCustomModel",
  "deleteWorkspaceModelAccessPolicy",
  "deleteWorkspaceOpenRouterCustomModel",
  "deleteWorkspaceOpperCustomModel",
  "deleteWorkspaceWebhook",
  "denyDeviceEnrollment",
  "denySlackUserLinkAccessRequest",
  "detachViewer",
  "disableCapability",
  "disconnectSocialConnection",
  "duplicateWorkspaceArtifact",
  "editQueueItem",
  "endBrowserSession",
  "endComputerSession",
  "endSessionRealtime",
  "executeSiteSql",
  "exportAppPackage",
  "forkSession",
  "fsDelete",
  "fsList",
  "fsListBatch",
  "fsMkdir",
  "fsMove",
  "fsWrite",
  "getAgentLearningSettings",
  "getPreferenceRegistryFullContent",
  "gitLog",
  "gitReadBatch",
  "gitShow",
  "gitStatus",
  "heartbeatBrowserSession",
  "heartbeatComputerSession",
  "heartbeatSessionRealtime",
  "heartbeatViewer",
  "importArchivedSession",
  "importEditableArtifact",
  "importLegacyWorkspaceInstructionPolicyDraft",
  "importSiteData",
  "importSiteSql",
  "inspectBrowserSessionWorkingCopy",
  "inspectMcpAuthentication",
  "installLibrarySkill",
  "installSkill",
  "migrateSiteSql",
  "mintTicket",
  "moveDocument",
  "moveQueueItem",
  "negotiateCodexRealtimeWebrtc",
  "notifyFromApp",
  "openBrowserTarget",
  "openBrowserTargetWithInventory",
  "openExternalBrowserAuthFlow",
  "pausePrivateScheduledTask",
  "pauseScheduledTask",
  "pinEditableArtifactVersion",
  "pinSessionCodexAccount",
  "postAgentSlackIntro",
  "postOpenGeniSlackAgentIntro",
  "prepareKnowledgeFile",
  "prepareKnowledgeSave",
  "previewMachineAudience",
  "previewOpenGeniSlackAgentUpdate",
  "promoteRigChange",
  "proposeRigChange",
  "publishBrowserRevision",
  "publishSandboxFileArtifact",
  "publishWorkspaceArtifactVersion",
  "querySiteSql",
  "readBrowserDom",
  "recordSiteOpened",
  "recoverSandbox",
  "redeliverWorkspaceWebhookDelivery",
  "refreshClaudeSubscriptionAccountUsage",
  "refreshCodexUsage",
  "refreshWorkspaceClaudeSubscriptionUsage",
  "reindexDocument",
  "rejectGoalRevision",
  "rejectPreferenceRegistryProposal",
  "rejectWorkspaceSkill",
  "removeCapabilityInstallation",
  "removeIntegrationFacet",
  "removeSessionLink",
  "removeSessionResources",
  "removeWorkspaceCloudIdentity",
  "removeWorkspaceMember",
  "removeWorkspaceSkill",
  "reorderChannels",
  "replayEventDelivery",
  "reportBrowserAuthRun",
  "resetSiteDataCollection",
  "resetSiteSql",
  "restoreKnowledgeEntry",
  "restoreWorkspaceSkill",
  "resumeBrowserSession",
  "resumeScheduledTask",
  "retrySession",
  "revertBrowserSessionWorkingCopyAdoption",
  "revokeSessionAdminAccess",
  "revokeSessionShareLink",
  "revokeUserResourceGrant",
  "rollbackCompanyProfile",
  "rollbackGoalRevision",
  "rollbackWorkspaceArtifact",
  "rollbackWorkspaceInstructionPolicyRevision",
  "runAppSync",
  "runSiteSqlQuery",
  "saveBrowserDownload",
  "saveBrowserRecording",
  "saveComposerDraft",
  "saveKnowledgeEntry",
  "saveNewSessionDraft",
  "saveWorkspaceSkill",
  "selectBrowserTarget",
  "sendEvent",
  "sendTestEvent",
  "setAgentCallHostPhones",
  "setAtlassianLifecycle",
  "setClaudeSubscriptionRotationSettings",
  "setCodexRotationSettings",
  "setDecisionCardSettings",
  "setMyDefaultExecutionTarget",
  "setOpenGeniSlackAgentUpdateSettings",
  "setSessionInboxMute",
  "setSessionModelAccount",
  "setSuperGrokRotationSettings",
  "setWorkspaceArtifactStatus",
  "setWorkspaceCustomModelDefinition",
  "setWorkspaceDefaultRig",
  "setWorkspaceInferenceState",
  "setWorkspaceModelKeyListPrice",
  "setWorkspacePauseTimer",
  "startBrowserAuthRun",
  "startBrowserRecording",
  "steerMessage",
  "steerQueueItem",
  "submitComposerDraft",
  "supersedePreferenceRegistry",
  "suspendBrowserSession",
  "swapActiveSandbox",
  "syncGitHubRepositories",
  "syncSessionRealtimeLedger",
  "terminalExec",
  "terminalPtyClose",
  "terminalPtyOpen",
  "terminalPtyResize",
  "terminalPtyWrite",
  "testWorkspaceCredentialProvider",
  "testWorkspaceWebhook",
  "transcribeAudio",
  "transitionGoogleDriveLifecycle",
  "triggerScheduledTask",
  "undoGovernedLearningActivation",
  "uninstallApiIntegration",
  "uninstallPlugin",
  "uninstallSkill",
  "unlinkGitHubInstallation",
  "updateAgent",
  "updateAgentSetup",
  "updateAppSync",
  "updateArtifactPin",
  "updateAutomationTemplate",
  "updateBotTemplate",
  "updateBrowserIdentity",
  "updateChannel",
  "updateCompanyProfile",
  "updateEventSource",
  "updateGoal",
  "updateMemberNotifications",
  "updateNetworkRoute",
  "updateRig",
  "updateScheduledTask",
  "updateSession",
  "updateSessionArchive",
  "updateSessionAttention",
  "updateSessionChannel",
  "updateSessionPin",
  "updateSessionRetention",
  "updateSessionSkills",
  "updateSessionUnattended",
  "updateSidebarLayout",
  "updateSiteLimitProfile",
  "updateSiteProject",
  "updateSiteSidebarState",
  "updateSiteSqlSettings",
  "updateVideoGenerationPolicy",
  "updateWorkspace",
  "updateWorkspaceArtifactAvatar",
  "updateWorkspaceModelAccessPolicy",
  "updateWorkspaceModelAccountSettings",
  "updateWorkspaceSettings",
  "updateWorkspaceWebhook",
  "verifyBrowserAuthRun",
  "verifyPersonalGitHubRepositorySelections",
  "verifyPublicGitHubRepositoryRef",
  "verifyRig",
  "verifyRigChange",
  "writeSiteData",
]);

/** Changes under a workspace's path that still ask, and why. */
export const WORKSPACE_ACCESS_ASKS: Readonly<
  Record<Exclude<WorkspaceAccessAskReason, "outside" | "unclassified">, ReadonlySet<string>>
> = {
  // Gives a person, chat, agent, key or outside system access, or more of it.
  access: new Set([
    "PATCH /v1/workspaces/:workspaceId/vaults/:vaultId",
    "POST /v1/workspaces/:workspaceId/connections/1password/install",
    "POST /v1/workspaces/:workspaceId/connections/:connectionId/managed-vaults",
    "POST /v1/workspaces/:workspaceId/github/installations",
    "POST /v1/workspaces/:workspaceId/published-artifacts/:artifactId/publication/restore",
    "POST /v1/workspaces/:workspaceId/social/connections",
    "POST /v1/workspaces/:workspaceId/tools/site-consent",
    "POST /v1/workspaces/:workspaceId/vault-providers/connections",
    "POST /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId/move",
    "POST /v1/workspaces/:workspaceId/vaults/link",
    "PUT /v1/workspaces/:workspaceId/connections/:connectionId/1password/token",
    "PUT /v1/workspaces/:workspaceId/credential-profile",
    "PUT /v1/workspaces/:workspaceId/end-users/:externalUserId/tool-credentials/:toolServerKey",
    "PUT /v1/workspaces/:workspaceId/integrations/teams/reach",
    "PUT /v1/workspaces/:workspaceId/published-artifacts/:artifactId/publication",
    "PUT /v1/workspaces/:workspaceId/published-artifacts/:siteId/session-access/:sessionId",
    "PUT /v1/workspaces/:workspaceId/sessions/:sessionId/credential-profile",
    "PUT /v1/workspaces/:workspaceId/sessions/:sessionId/vault-policy",
    "PUT /v1/workspaces/:workspaceId/slack-task-policy",
    "PUT /v1/workspaces/:workspaceId/vault-providers/connections/:connectionId/credentials",
    "PUT /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId/approval",
    "activateAgentSetup",
    "addExternalWorkspaceMember",
    "addWorkspaceMember",
    "approveDeviceEnrollment",
    "approveSlackUserLinkAccessRequest",
    "changeMachineAudience",
    "changePreferenceRegistryScope",
    "codexConnectPoll",
    "completeWorkspaceClaudeSubscriptionOAuth",
    "configureIntegrationFacet",
    "connectClaudeSubscriptionSetupToken",
    "connectWorkspaceOrganizationConnector",
    "createCapability",
    "createConnection",
    "createGitHubAppManifest",
    "createOpenGeniSlackAgent",
    "createSessionShareLink",
    "createSiteAuthConnection",
    "createWorkspaceCloudIdentity",
    "designateCodexAppsAccount",
    "enableCapability",
    "enableMachineScreenControl",
    "grantSessionAdminAccess",
    "grantSessionWorkspaceAccess",
    "installApiIntegration",
    "installAppPackage",
    "installFikenConnection",
    "installPlugin",
    "issueUserResourceGrant",
    "linkSlackUserAsOrganizationMember",
    "prepareSlackUserLinkAccess",
    "putAgentSlackAvailability",
    "putWorkspaceAwsRole",
    "putWorkspaceCloudIdentity",
    "reclassifyDocumentAuthority",
    "reconnectPersonalGitHub",
    "refreshScheduledTaskAccess",
    "replacePersonalGitHubRepositorySelections",
    "requestSetupConnection",
    "requestSlackUserLinkWorkspaceAccess",
    "saveAgentLearningSettings",
    "saveAtlassianSources",
    "saveCustomApiOAuthApp",
    "saveGoogleDriveFacetSource",
    "setOpenGeniSlackBotOrganizationAccess",
    "setOrganizationApiIntegrationHere",
    "setOwnResourceReach",
    "startApiIntegrationOAuth",
    "startConnectionOAuth",
    "startCustomApiOAuth",
    "startFikenOAuth",
    "startOpenGeniSlackBotInstall",
    "startPersonalGitHubOAuth",
    "startSocialOAuth",
    "startWorkspaceClaudeSubscriptionOAuth",
    "supergrokConnectPoll",
    "updateCompanyProfileAgentPolicy",
    "updateConnection",
    "updateConnectorToolPermissions",
    "updateEditableArtifactVisibility",
    "updateFileReach",
    "updateFileVisibility",
    "updateGitHubActionPolicy",
    "updateKnowledgeEntryReach",
    "updateMachineOperationPolicy",
    "updateMachineReach",
    "updateMemorySlackPublicationConfiguration",
    "updateOpenGeniSlackAgent",
    "updateOpenGeniSlackChannelRoutes",
    "updateRigReach",
    "updateSessionAgent",
    "updateSessionMcpApprovalPolicy",
    "updateSessionMcpToolPermissions",
    "updateSessionToolPolicy",
    "updateSessionVisibility",
    "updateSiteAuthConnection",
    "updateSkillReach",
    "updateWorkspaceArtifactVisibility",
    "updateWorkspaceCloudIdentity",
    "updateWorkspaceMember",
    "upgradeAppPackage",
  ]),
  // Creates, shows or replaces a secret whatever it is given, or removes one
  // from stored history for good, which the route allows only once confirmed.
  secret: new Set([
    "PATCH /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId",
    "POST /v1/workspaces/:workspaceId/secret-redactions",
    "POST /v1/workspaces/:workspaceId/vaults/:vaultId/items",
    "POST /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId/fields/:fieldId/restore",
    "POST /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId/fields/:fieldId/reveal",
    "POST /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId/restore",
    "advanceConnectAttempt",
    "attachBrowserSession",
    "attachComputerSession",
    "attachViewer",
    "beginConnect",
    "cancelConnectAttempt",
    "codexConnectStart",
    "createApiKey",
    "createAppWebhook",
    "createEventSource",
    "createWorkspaceWebhook",
    "finishUnfinishedConnectSetups",
    "mintEnrollToken",
    "negotiateGatewayRealtime",
    "negotiateRealtimeWebsocket",
    "negotiateXaiSubscriptionRealtime",
    "putWorkspaceCredentialProvider",
    "rotateEventSourceSecret",
    "rotateSessionMcpCredentials",
    "rotateWorkspaceCredentialProviderSecret",
    "rotateWorkspaceWebhookSecret",
    "supergrokConnectStart",
    "updateAppWebhook",
  ]),
  // Runs a connected app's tool or answers for it: those keep their own approval settings.
  connected_app: new Set([
    "POST /v1/workspaces/:workspaceId/codemode/calls",
    "POST /v1/workspaces/:workspaceId/social/posts",
    "POST /v1/workspaces/:workspaceId/tools/approval-review",
    "POST /v1/workspaces/:workspaceId/tools/approvals",
    "POST /v1/workspaces/:workspaceId/tools/invoke",
    "POST /v1/workspaces/:workspaceId/tools/readiness",
    "POST /v1/workspaces/:workspaceId/tools/site-setup",
    "POST /v1/workspaces/:workspaceId/tools/target-approvals",
    "callWorkspaceSiteTool",
  ]),
  // Spends or limits credits, or changes what the organization shares or the
  // person has as their own: machines, subscriptions and connected accounts.
  person_or_organization: new Set([
    "DELETE /v1/workspaces/:workspaceId/vault-providers/connections/:connectionId",
    "PATCH /v1/workspaces/:workspaceId/codex/accounts/:accountId/extra-credits",
    "POST /v1/workspaces/:workspaceId/codex/accounts/:accountId/reset-credits/redeem",
    "POST /v1/workspaces/:workspaceId/personal-instructions/changes/:revisionId/dismiss",
    "POST /v1/workspaces/:workspaceId/personal-instructions/changes/:revisionId/undo",
    "PUT /v1/workspaces/:workspaceId/members/external/:memberSource/:memberExternalId/allowance",
    "activateClaudeSubscriptionAccount",
    "activateCodexAccount",
    "activateSuperGrokAccount",
    "claimClaudeSubscriptionAccountLimitReset",
    "clearWorkspaceAllowance",
    "deleteConnection",
    "disconnectAntigravityAccount",
    "disconnectClaudeSubscriptionAccount",
    "disconnectCodexAccount",
    "disconnectSuperGrokAccount",
    "grantWorkspaceCredits",
    "openMachinePrivacySettings",
    "removeEnrollment",
    "renameAntigravityAccount",
    "renameClaudeSubscriptionAccount",
    "renameCodexAccount",
    "renameSuperGrokAccount",
    "runDocumentDefaultCollectionBackfill",
    "setAntigravityAccountAllocator",
    "setClaudeSubscriptionAccountAllocator",
    "setCodexAccountAllocator",
    "setMemberAllowance",
    "setSuperGrokAccountAllocator",
    "setWorkspaceAllowance",
    "updateMachineAgent",
  ]),
  // Answers something that waits for a person.
  approval: new Set([
    "POST /v1/workspaces/:workspaceId/learning/revisions/:revisionId/activate",
    "actOnMemorySlackPublication",
    "activateCompanyProfileRevision",
    "activatePreferenceRegistryRevision",
    "activateWorkspaceInstructionPolicyRevision",
    "applyGoalRevision",
    "continueAfterCapabilitySetup",
    "resolveInteractionIntervention",
    "reviewAgentInstruction",
    "reviewKnowledgeEntries",
    "reviewKnowledgeEntry",
  ]),
  // Removes the workspace itself.
  delete_workspace: new Set(["deleteWorkspace"]),
};

/** What a schedule's runs may use, beyond what any chat here has. */
const SCHEDULE_ACCESS_FIELDS = [
  ".agentLearning",
  ".visibility",
  ".connectionAuthorities",
  ".pinnedAccounts",
  ".adoptSessionSettings",
  ".vaultPolicy",
  ".agentConfig.agent.toolServers",
  ".agentConfig.agent.vaultPolicy",
  ".agentConfig.vaultPolicy",
  ".agentConfig.firstPartyMcpPermissions",
  ".agentConfig.incidentTelemetryPreflight",
  ".agentConfig.mcpApprovalPolicies",
  ".agentConfig.mcpServers",
  ".agentConfig.toolPolicy",
] as const;

/**
 * Request fields that give access, by action: a call that fills one asks,
 * though the action otherwise runs.
 */
const ACCESS_FIELDS: Readonly<Record<string, readonly string[]>> = {
  createSession: [
    ".firstPartyMcpPermissions",
    ".agentLearning",
    ".mcpServers",
    ".mcpApprovalPolicies",
    ".agent.toolServers",
    ".agent.vaultPolicy",
    ".vaultPolicy",
  ],
  createScheduledTask: SCHEDULE_ACCESS_FIELDS,
  updateScheduledTask: SCHEDULE_ACCESS_FIELDS,
  // A copy others can open shows them everything in the chat.
  forkSession: [".visibility"],
  updateAgentSetup: [".choice.approvals"],
  updateWorkspaceWebhook: [".url", ".eventTypes"],
  createAgent: [".toolPermissions", ".cloudIdentities", ".repositories", ".editAccess"],
  updateAgent: [
    ".toolPermissions",
    ".cloudIdentities",
    ".repositories",
    ".editAccess",
    ".visibility",
  ],
  updateWorkspaceSettings: [
    ".sessionToolDefaults",
    ".sessionAgentDefaults",
    ".slackReactionSummon",
  ],
};

/** Request fields that decide who pays: a call that fills one asks. */
const CREDIT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  updateVideoGenerationPolicy: [".fundingSource"],
  updateWorkspaceSettings: [".allowCreditModels"],
};

/** Where a new record says whose it is; one of the person's own goes with them. */
const OWNER_FIELDS: Readonly<Record<string, string>> = {
  "POST /v1/workspaces/:workspaceId/vaults": "ownerKind",
  addDocument: "authorityKind",
  createKnowledgeDrop: "authorityKind",
  createPreferenceRegistryProposal: "scope",
  createRig: "scope",
  createWorkspaceInstructionPolicyDraft: "scope",
  createWorkspaceInstructionPolicyOnboardingProposal: "scope",
  saveKnowledgeEntry: "scope",
  saveWorkspaceSkill: "scope",
};

/** The record each action changes, by the path parameter that names it. */
const CHANGED_RECORDS: Readonly<Record<string, readonly [WorkspaceAccessRecord["kind"], string]>> =
  {
    "DELETE /v1/workspaces/:workspaceId/vaults/:vaultId": ["vault", "vaultId"],
    "DELETE /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId": ["vault", "vaultId"],
    "POST /v1/workspaces/:workspaceId/rigs/:rigId/versions": ["rig", "rigId"],
    "POST /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId/approval/grants/:grantId/revoke":
      ["vault", "vaultId"],
    "POST /v1/workspaces/:workspaceId/vaults/:vaultId/sync": ["vault", "vaultId"],
    activateRigVersion: ["rig", "rigId"],
    archiveKnowledgeEntry: ["knowledge", "entryId"],
    correctPreferenceRegistry: ["skill", "preferenceId"],
    deactivatePreferenceRegistry: ["skill", "preferenceId"],
    deleteAgent: ["agent", "agentId"],
    deleteDocument: ["document", "documentId"],
    deleteRig: ["rig", "rigId"],
    moveDocument: ["document", "documentId"],
    promoteRigChange: ["rig", "rigId"],
    proposeRigChange: ["rig", "rigId"],
    reindexDocument: ["document", "documentId"],
    rejectPreferenceRegistryProposal: ["skill", "preferenceId"],
    rejectWorkspaceSkill: ["skill", "skillId"],
    removeWorkspaceSkill: ["skill", "skillId"],
    restoreKnowledgeEntry: ["knowledge", "entryId"],
    restoreWorkspaceSkill: ["skill", "skillId"],
    supersedePreferenceRegistry: ["skill", "preferenceId"],
    updateAgent: ["agent", "agentId"],
    updateRig: ["rig", "rigId"],
    verifyRig: ["rig", "rigId"],
    verifyRigChange: ["rig", "rigId"],
  };

/** The record this call changes, unless it makes a new one that says it is the workspace's. */
function changedRecord(
  id: string,
  path: Readonly<Record<string, unknown>>,
  body: Readonly<Record<string, unknown>>,
): WorkspaceAccessRecord | null {
  // A save creates or changes: the route refuses these as new when they exist.
  if (id === "saveKnowledgeEntry")
    return body["expectedVersion"] === 0 && body["scope"] === "workspace"
      ? null
      : { kind: "knowledge", id: String(body["entryId"]) };
  if (id === "saveWorkspaceSkill")
    return body["expectedRevisionId"] === null
      ? null
      : { kind: "skill", id: String(body["skillId"]) };
  const changed = CHANGED_RECORDS[id];
  return changed ? { kind: changed[0], id: String(path[changed[1]]) } : null;
}

/** Whether "organization" stands anywhere in a body, the one word every route uses for it. */
function namesOrganization(value: unknown): boolean {
  if (value === "organization") return true;
  return (
    value !== null && typeof value === "object" && Object.values(value).some(namesOrganization)
  );
}

const IN_WORKSPACE = "/v1/workspaces/:workspaceId";

/** The workspace an action's route names, as the call gives it. */
function namedWorkspace(
  entry: ActionCatalogEntry,
  pathParameters: Readonly<Record<string, unknown>>,
  hereWorkspaceId: string,
): unknown {
  if (entry.path.includes(":workspaceId")) return pathParameters["workspaceId"] || hereWorkspaceId;
  if (entry.path.startsWith("/v1/workspaces/:scopeId/")) return pathParameters["scopeId"];
  // A workspace named by its external identity; which one is known only to the route.
  if (entry.path.startsWith("/v1/workspaces/external/:")) return null;
  return hereWorkspaceId;
}

/**
 * Whether a chat with full access in `hereWorkspaceId` runs this call at once
 * or the person allows it first. A read of the organization or the person's
 * account runs, as in every chat; a read in another workspace asks.
 */
export function workspaceAccessDecision(
  entry: ActionCatalogEntry,
  call: { pathParameters?: unknown; body?: unknown },
  hereWorkspaceId: string,
): WorkspaceAccessDecision {
  const asks = (reason: WorkspaceAccessAskReason) => ({ runs: false, reason }) as const;
  const path =
    call.pathParameters !== null && typeof call.pathParameters === "object"
      ? (call.pathParameters as Record<string, unknown>)
      : {};
  if (namedWorkspace(entry, path, hereWorkspaceId) !== hereWorkspaceId) return asks("outside");
  if (appActionCallCarriesSecrets(entry, call.body)) return asks("secret");
  // A read, or opening a checkout page, which is its own confirmation.
  if (!appActionChangesState(entry) || !appActionNeedsConfirmation(entry)) return { runs: true };
  if (entry.path !== IN_WORKSPACE && !entry.path.startsWith(`${IN_WORKSPACE}/`))
    return asks("outside");
  for (const [reason, actions] of Object.entries(WORKSPACE_ACCESS_ASKS))
    if (actions.has(entry.id)) return asks(reason as keyof typeof WORKSPACE_ACCESS_ASKS);
  if (!WORKSPACE_ACCESS_RUNS.has(entry.id)) return asks("unclassified");
  // A message runs; an answer to a waiting approval or question is a person's.
  if (entry.id === "sendEvent" && eventType(call.body) !== "user.message") return asks("approval");
  if ((ACCESS_FIELDS[entry.id] ?? []).some((field) => appActionBodyFills(call.body, field)))
    return asks("access");
  if ((CREDIT_FIELDS[entry.id] ?? []).some((field) => appActionBodyFills(call.body, field)))
    return asks("person_or_organization");
  const body = parsedArguments(call.body) ?? {};
  const owner = body[OWNER_FIELDS[entry.id] ?? ""];
  if (namesOrganization(body) || owner === "user" || owner === "personal")
    return asks("person_or_organization");
  const record = changedRecord(entry.id, path, body);
  return record ? { ...asks("person_or_organization"), record } : { runs: true };
}

/**
 * The decision once the server has looked up the record it depends on.
 * `staysHere` says whether that record is the workspace's own; a lookup that
 * fails asks.
 */
export async function settledWorkspaceAccess(
  decision: WorkspaceAccessDecision,
  staysHere: (record: WorkspaceAccessRecord) => Promise<boolean>,
): Promise<WorkspaceAccessDecision> {
  if (decision.runs || !decision.record) return decision;
  const here = await staysHere(decision.record).catch(() => false);
  return here ? { runs: true } : { runs: false, reason: decision.reason };
}

function eventType(body: unknown): unknown {
  return body !== null && typeof body === "object" ? (body as { type?: unknown }).type : undefined;
}

/**
 * The same, for an admin_action_call's arguments; null when it names no action
 * or one only a browser can do, which is refused whatever the answer.
 */
export function workspaceAccessCallDecision(
  args: unknown,
  hereWorkspaceId: string,
): WorkspaceAccessDecision | null {
  const call = parsedArguments(args);
  if (!call) return null;
  const { id, pathParameters, body } = call;
  const entry = typeof id === "string" ? findAppAction(id) : undefined;
  if (!entry || entry.browserOnly) return null;
  return workspaceAccessDecision(entry, { pathParameters, body }, hereWorkspaceId);
}

/** Whether the action's answer shows a secret, which then stands in the chat. */
export function appActionCallShowsSecret(args: unknown): boolean {
  const id = parsedArguments(args)?.["id"];
  const entry = typeof id === "string" ? findAppAction(id) : undefined;
  return (entry?.secretFields ?? []).some((field) => !field.startsWith("request"));
}

/** Every change inside a workspace, which the lists above must name exactly once. */
export function changesInsideAWorkspace(): ActionCatalogEntry[] {
  return ACTION_CATALOG.filter(
    (entry) =>
      (entry.path === IN_WORKSPACE || entry.path.startsWith(`${IN_WORKSPACE}/`)) &&
      appActionNeedsConfirmation(entry),
  );
}

/* ----------------------------------------------------------------------------
   Opengeni's own tools that reach another workspace when given its id. With
   full access in this workspace only, each such call asks, reads included.
   -------------------------------------------------------------------------- */

/** The question for a call of each tool on another workspace, before its name. */
const OTHER_WORKSPACE_TOOLS: Readonly<Record<string, string>> = {
  sessions_list: "List the chats",
  session_get: "Read",
  session_events: "Read",
  session_wait: "Follow",
  session_queue_message: "Send a message to",
  session_steer: "Send new instructions to",
  session_pause: "Pause",
  session_resume: "Resume",
  decision_card: "Read your decision cards",
};

const DECISION_CARD_QUESTIONS: Readonly<Record<string, string>> = {
  priority: "Change the priority of one of your decision cards",
  answer: "Record your answer on one of your decision cards",
};

/** What a tool call on another workspace reaches there; null for any other call. */
export type OtherWorkspaceToolCall = {
  toolName: string;
  /** The other workspace's id, or "all" for every workspace the person can use. */
  workspaceId: string;
  /** The one chat it names, if it names just one. */
  sessionId?: string;
  /** What the call does, for the card's question. */
  what: string;
};

export function otherWorkspaceToolCall(
  toolName: string,
  args: unknown,
  hereWorkspaceId: string,
): OtherWorkspaceToolCall | null {
  const what = Object.hasOwn(OTHER_WORKSPACE_TOOLS, toolName)
    ? OTHER_WORKSPACE_TOOLS[toolName]
    : undefined;
  if (what === undefined) return null;
  const call = parsedArguments(args);
  const workspaceId = call?.["workspaceId"];
  if (!call || typeof workspaceId !== "string" || workspaceId === hereWorkspaceId) return null;
  const targets = call["targets"];
  const only = Array.isArray(targets) && targets.length === 1 ? targets[0] : null;
  const sessionId =
    call["sessionId"] ??
    (only !== null && typeof only === "object"
      ? (only as Record<string, unknown>)["sessionId"]
      : null);
  const action = call["action"];
  return {
    toolName,
    workspaceId,
    ...(typeof sessionId === "string" ? { sessionId } : {}),
    what:
      toolName === "decision_card" && typeof action === "string"
        ? (DECISION_CARD_QUESTIONS[action] ?? what)
        : what,
  };
}

/**
 * The app action that names the same chat or workspace, so a card for such a
 * call reads its names the way every other card does.
 */
export function otherWorkspaceToolTarget(call: OtherWorkspaceToolCall): {
  id: string;
  pathParameters: Record<string, string>;
} {
  return {
    id: call.sessionId ? "getSession" : "listSessionPage",
    pathParameters: {
      workspaceId: call.workspaceId,
      ...(call.sessionId ? { sessionId: call.sessionId } : {}),
    },
  };
}

/** The question a card asks before such a call runs, naming the workspace as the server read it. */
export function otherWorkspaceToolTitle(
  call: OtherWorkspaceToolCall,
  targets?: AppActionTargets,
): string {
  const quoted = (parameter: string) => {
    const label = targets ? appActionTargetLabel(targets, parameter) : undefined;
    return label ? `“${label}”` : undefined;
  };
  if (call.workspaceId === "all") return `${call.what} in all your workspaces?`;
  const name = quoted("workspaceId");
  const where = name ? `workspace ${name}` : "another workspace";
  if (call.toolName === "sessions_list" || call.toolName === "decision_card")
    return `${call.what} in ${where}?`;
  const chat = quoted("sessionId");
  const which = call.sessionId ? (chat ? `chat ${chat}` : "a chat") : "chats";
  return `${call.what} ${which} in ${where}?`;
}

function parsedArguments(args: unknown): Record<string, unknown> | null {
  let value = args;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

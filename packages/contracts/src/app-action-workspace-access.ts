import { ACTION_CATALOG } from "./app-action-catalog.gen";
import {
  type AccessValue,
  type AccessValueName,
  type ChatTools,
  givesAccess,
} from "./app-action-access-within";
import type { ActionCatalogEntry } from "./app-action-catalog-types";
import type { Permission } from "./permissions";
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
  kind: "rig" | "agent" | "knowledge" | "document" | "skill" | "vault" | "connection";
  id: string;
};

/** Something with a visibility of its own. */
export type WorkspaceAccessShared = {
  kind: "chat" | "file" | "app" | "document" | "agent" | "schedule" | "project" | "event_source";
  id: string;
};

/** What already has access: the chat that calls, or what the call changes. */
export type WorkspaceAccessHolder =
  | { kind: "own_chat" }
  | { kind: "workspace" }
  | { kind: "chat" | "schedule" | "agent"; id: string };

/**
 * Something the call alone doesn't say, so the server looks it up. The call
 * runs only when every one of its checks holds.
 */
export type WorkspaceAccessCheck =
  /** The record it changes is the workspace's own, not the organization's or a person's. */
  | { kind: "own"; record: WorkspaceAccessRecord }
  /** What it shows to the workspace is already visible there. */
  | { kind: "shared"; item: WorkspaceAccessShared }
  /** It gives no more than is there already. */
  | { kind: "within"; holder: WorkspaceAccessHolder; wants: readonly AccessValue[] }
  /** Nothing is blocked that asking first would open; without an id, anywhere here. */
  | { kind: "nothing_blocked"; connectionId: string | null }
  /** The person lets agents publish this kind of learning without a review. */
  | { kind: "automatic"; learning: "knowledge" | "instructions" | "skills" }
  /** The person doesn't review this goal's changes, nor does it loosen that. */
  | { kind: "goal"; sessionId: string; mutationPolicy?: unknown };

/**
 * What only the organization can give. A change that runs without a question
 * goes to its route without these, so one that reaches the organization by a
 * way nobody listed here is refused there.
 */
export const WORKSPACE_ACCESS_WITHHOLDS: readonly Permission[] = [
  "account:admin",
  "billing:manage",
  "workspace:create",
];

/** With `checks` the call asks unless the server finds that they all hold (`settledWorkspaceAccess`). */
export type WorkspaceAccessDecision =
  | { runs: true }
  | {
      runs: false;
      reason: WorkspaceAccessAskReason;
      checks?: readonly WorkspaceAccessCheck[];
    };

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
  "DELETE /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId",
  "PATCH /v1/workspaces/:workspaceId/codex/source",
  "PATCH /v1/workspaces/:workspaceId/published-artifacts/:artifactId/publication/reports/:reportId",
  "PATCH /v1/workspaces/:workspaceId/vaults/:vaultId",
  "POST /v1/workspaces/:workspaceId/chat/completions",
  "POST /v1/workspaces/:workspaceId/cloud-identities/:cloud/:identityId/verify",
  "POST /v1/workspaces/:workspaceId/cloud-identities/:cloud/verify",
  "POST /v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey/pause",
  "POST /v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey/resume",
  "POST /v1/workspaces/:workspaceId/learning/revisions",
  "POST /v1/workspaces/:workspaceId/published-artifacts/:artifactId/files",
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
  "PUT /v1/workspaces/:workspaceId/published-artifacts/:siteId/session-access/:sessionId",
  "PUT /v1/workspaces/:workspaceId/sessions/:sessionId/vault-policy",
  "acknowledgeStream",
  "actInBrowser",
  "actInComputer",
  "activateCodexRealtimeConnection",
  "activatePreferenceRegistryRevision",
  "activateRigVersion",
  "activateWorkspaceInstructionPolicyRevision",
  "addDocument",
  "addSessionLink",
  "adoptBrowserSessionWorkingCopy",
  "advanceExternalBrowserAuthRun",
  "answerAgentCall",
  "appendArchivedSessionEvents",
  "applyGoalRevision",
  "archiveEditableArtifact",
  "archiveKnowledgeEntry",
  "beginFileUpload",
  "beginSessionRealtime",
  "callNativeComputerTool",
  "cancelSessionBackgroundCommand",
  "cancelSlackUserLinkAccess",
  "checkSessionRealtimeSpokenStop",
  "clearCodexAppsAccount",
  "clearSessionContext",
  "closeBrowserTarget",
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
  "deleteConnection",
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
  "releaseSessionRealtimeConnection",
  "removeCapabilityInstallation",
  "removeIntegrationFacet",
  "removeSessionLink",
  "removeSessionResources",
  "removeWorkspaceCloudIdentity",
  "removeWorkspaceSkill",
  "reorderChannels",
  "replayEventDelivery",
  "reportBrowserAuthRun",
  "reportSessionRealtimeSpokenStop",
  "resetSiteDataCollection",
  "resetSiteSql",
  "restoreKnowledgeEntry",
  "restoreWorkspaceSkill",
  "resumeBrowserSession",
  "resumeScheduledTask",
  "retrySession",
  "revertBrowserSessionWorkingCopyAdoption",
  "reviewKnowledgeEntry",
  "revokeSessionAdminAccess",
  "revokeSessionShareLink",
  "revokeUserResourceGrant",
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
  "updateConnectorToolPermissions",
  "updateEditableArtifactVisibility",
  "updateEventSource",
  "updateFileReach",
  "updateFileVisibility",
  "updateGitHubActionPolicy",
  "updateGoal",
  "updateMemberNotifications",
  "updateNetworkRoute",
  "updateRig",
  "updateScheduledTask",
  "updateSession",
  "updateSessionAgent",
  "updateSessionArchive",
  "updateSessionAttention",
  "updateSessionChannel",
  "updateSessionMcpApprovalPolicy",
  "updateSessionMcpToolPermissions",
  "updateSessionPin",
  "updateSessionRetention",
  "updateSessionSkills",
  "updateSessionToolPolicy",
  "updateSessionUnattended",
  "updateSessionVisibility",
  "updateSidebarLayout",
  "updateSiteProject",
  "updateSiteSidebarState",
  "updateSiteSqlSettings",
  "updateVideoGenerationPolicy",
  "updateWorkspace",
  "updateWorkspaceArtifactAvatar",
  "updateWorkspaceArtifactVisibility",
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
    "POST /v1/workspaces/:workspaceId/connections/1password/install",
    "POST /v1/workspaces/:workspaceId/connections/:connectionId/managed-vaults",
    "POST /v1/workspaces/:workspaceId/github/installations",
    "POST /v1/workspaces/:workspaceId/learning/revisions/:revisionId/activate",
    "POST /v1/workspaces/:workspaceId/learning/rollback",
    "POST /v1/workspaces/:workspaceId/published-artifacts/:artifactId/publication/fixes",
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
    "PUT /v1/workspaces/:workspaceId/sessions/:sessionId/credential-profile",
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
    "deleteWorkspaceModelAccessPolicy",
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
    "removeWorkspaceMember",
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
    "updateMachineOperationPolicy",
    "updateMachineReach",
    "updateMemorySlackPublicationConfiguration",
    "updateOpenGeniSlackAgent",
    "updateOpenGeniSlackChannelRoutes",
    "updateRigReach",
    "updateSessionAccessDefault",
    "updateSiteAuthConnection",
    "updateWorkspaceCloudIdentity",
    "updateWorkspaceMember",
    "updateWorkspaceModelAccessPolicy",
    "upgradeAppPackage",
  ]),
  // Creates, shows or replaces a secret whatever it is given, or removes one
  // from stored history for good, which the route allows only once confirmed.
  secret: new Set([
    "DELETE /v1/workspaces/:workspaceId/vaults/:vaultId",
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
  // Spends or limits credits, changes a limit on what may be spent, or changes
  // what the organization shares or the person has as their own: machines,
  // subscriptions and connected accounts.
  person_or_organization: new Set([
    "DELETE /v1/workspaces/:workspaceId/vault-providers/connections/:connectionId",
    "PATCH /v1/workspaces/:workspaceId/codex/accounts/:accountId/extra-credits",
    "POST /v1/workspaces/:workspaceId/codex/accounts/:accountId/reset-credits/redeem",
    "POST /v1/workspaces/:workspaceId/personal-instructions/changes/:revisionId/dismiss",
    "POST /v1/workspaces/:workspaceId/personal-instructions/changes/:revisionId/undo",
    "PUT /v1/workspaces/:workspaceId/members/external/:memberSource/:memberExternalId/allowance",
    "activateClaudeSubscriptionAccount",
    "activateCodexAccount",
    "activateCompanyProfileRevision",
    "activateSuperGrokAccount",
    "claimClaudeSubscriptionAccountLimitReset",
    "clearWorkspaceAllowance",
    "codexDisconnect",
    "disconnectAntigravityAccount",
    "disconnectClaudeSubscriptionAccount",
    "disconnectCodexAccount",
    "disconnectCursorAccount",
    "disconnectSuperGrokAccount",
    "grantWorkspaceCredits",
    "openMachinePrivacySettings",
    "removeEnrollment",
    "renameAntigravityAccount",
    "renameClaudeSubscriptionAccount",
    "renameCodexAccount",
    "renameCursorAccount",
    "renameSuperGrokAccount",
    "rollbackCompanyProfile",
    "runDocumentDefaultCollectionBackfill",
    "setAntigravityAccountAllocator",
    "setClaudeSubscriptionAccountAllocator",
    "setCodexAccountAllocator",
    "setCursorAccountAllocator",
    "setMemberAllowance",
    "setOpenGeniSlackAgentUpdateSettings",
    "setSuperGrokAccountAllocator",
    "setWorkspaceAllowance",
    "updateCompanyProfile",
    "updateKnowledgeEntryReach",
    "updateMachineAgent",
    "updateSiteLimitProfile",
    "updateSkillReach",
  ]),
  // Answers something that waits for a person.
  approval: new Set([
    "actOnMemorySlackPublication",
    "continueAfterCapabilitySetup",
    "resolveInteractionIntervention",
    "reviewAgentInstruction",
    "reviewKnowledgeEntries",
  ]),
  // Removes the workspace itself.
  delete_workspace: new Set(["deleteWorkspace"]),
};

/** A schedule's fields that give its runs access nothing here compares. */
const SCHEDULE_ACCESS_FIELDS = [
  ".connectionAuthorities",
  ".adoptSessionSettings",
  ".agentConfig.knowledgeSource",
  ".action.connection",
  ".action.ownerSubjectId",
  ".action.ownerAccount",
] as const;

/** What a message brings with it: the person's own accounts, or new credentials. */
const MESSAGE_ACCESS_FIELDS = [
  ".mcpCredentialUpdates",
  ".connectionAuthorities",
  ".connectionAccounts",
  ".personalResourceAttachment",
] as const;

/**
 * Request fields that give access, by action: a call that fills one asks,
 * though the action otherwise runs.
 */
const ACCESS_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "PATCH /v1/workspaces/:workspaceId/vaults/:vaultId": [".availability", ".takesNewSecrets"],
  createSession: [
    ".mcpServers",
    ".mcpApprovalPolicies",
    ".agent.toolServers",
    ".connectionAuthorities",
    ".connectionAccounts",
    ".personalResourceAttachment",
  ],
  createScheduledTask: [
    ...SCHEDULE_ACCESS_FIELDS,
    ".pinnedAccounts",
    ".agentConfig.agent.toolServers",
    ".agentConfig.incidentTelemetryPreflight",
    ".agentConfig.mcpApprovalPolicies",
    ".agentConfig.mcpServers",
  ],
  updateScheduledTask: SCHEDULE_ACCESS_FIELDS,
  sendEvent: MESSAGE_ACCESS_FIELDS.map((field) => `.payload${field}`),
  steerMessage: MESSAGE_ACCESS_FIELDS,
  submitComposerDraft: MESSAGE_ACCESS_FIELDS,
  updateWorkspaceWebhook: [".url", ".eventTypes"],
  createAgent: [".cloudIdentities", ".repositories"],
  createAgentFromTemplate: [".repositories"],
  // Credentials the deployment puts in every sandbox of the rig.
  createRig: [".credentialHooks"],
  "POST /v1/workspaces/:workspaceId/rigs/:rigId/versions": [".credentialHooks"],
  proposeRigChange: [".payload.credentialHooks"],
  createNetworkRoute: [".configuration.credential"],
  updateNetworkRoute: [".configuration.credential"],
  updateWorkspaceSettings: [
    ".transcription.primary.credentialConnectionId",
    ".transcription.fallback.targets[].credentialConnectionId",
  ],
};

/**
 * Request fields that give access unless every value in them is one of these,
 * which only narrow what there is.
 */
const NARROWING_VALUES: Readonly<Record<string, Readonly<Record<string, readonly unknown[]>>>> = {
  createSession: { ".agentLearning": ["off"] },
  saveNewSessionDraft: { ".options.agentLearning": ["off"] },
  // One that runs as the workspace is nobody's, so no person's access limits it.
  createScheduledTask: { ".agentLearning.settings": ["off"], ".runAs": ["creator"] },
  updateScheduledTask: { ".agentLearning.settings": ["off"] },
  createAgent: { ".toolPermissions[].permission": ["block"] },
  updateAgentSetup: { ".choice.approvals[].permission": ["block"] },
  updateSessionMcpApprovalPolicy: { ".requireApproval": [true] },
  updateWorkspaceModelAccountSettings: {
    ".personalConnectionsAllowed": [false],
    ".personalFallbackAllowed": [false],
  },
  updateWorkspaceSettings: { ".recordings.defaultVisibility": ["private"] },
  // Who outside the workspace an app's data is for, once the app is shared.
  defineSiteDataCollection: { ".guestAccess": ["none"], ".audience": ["members"] },
  defineSiteSqlQuery: { ".audience": ["managers"] },
  updateSiteSqlSettings: { ".audience": ["members"] },
};

/**
 * Request fields that give access unless the server finds that it is there
 * already: in the chat that calls, for something new, or in what is changed.
 */
const COMPARED_FIELDS: Readonly<
  Record<
    string,
    {
      holder: WorkspaceAccessHolder["kind"];
      fields: Readonly<Record<string, AccessValueName>>;
    }
  >
> = {
  createSession: {
    holder: "own_chat",
    fields: {
      ".firstPartyMcpPermissions": "permissions",
      ".agent.capabilities": "capabilities",
      ".agent.vaultPolicy": "vaults",
      ".vaultPolicy": "vaults",
      ".resources": "personalRepositories",
    },
  },
  saveNewSessionDraft: {
    holder: "own_chat",
    fields: {
      ".options.firstPartyMcpPermissions": "permissions",
      ".options.agent.capabilities": "capabilities",
      ".options.agent.vaultPolicy": "vaults",
      ".resources": "personalRepositories",
    },
  },
  createScheduledTask: {
    holder: "own_chat",
    fields: {
      ".vaultPolicy": "vaults",
      ".agentConfig.firstPartyMcpPermissions": "permissions",
      ".agentConfig.agent.capabilities": "capabilities",
      ".agentConfig.agent.vaultPolicy": "vaults",
      ".agentConfig.vaultPolicy": "vaults",
      ".agentConfig.resources": "personalRepositories",
    },
  },
  updateScheduledTask: {
    holder: "schedule",
    fields: {
      ".vaultPolicy": "vaults",
      ".pinnedAccounts": "pinnedAccounts",
      ".agentConfig": "scheduleConfig",
      ".agentConfig.firstPartyMcpPermissions": "permissions",
    },
  },
  "PUT /v1/workspaces/:workspaceId/sessions/:sessionId/vault-policy": {
    holder: "chat",
    fields: { ".policy": "vaults" },
  },
  updateSessionAgent: {
    holder: "chat",
    fields: { ".agent.capabilities": "capabilities", ".agent.vaultPolicy": "vaults" },
  },
  updateSessionToolPolicy: { holder: "chat", fields: { "": "toolPolicy" } },
  // What it leaves behind is added by keptRules.
  forkSession: { holder: "chat", fields: {} },
  sendEvent: { holder: "chat", fields: { ".payload.resources": "personalRepositories" } },
  steerMessage: { holder: "chat", fields: { ".resources": "personalRepositories" } },
  saveComposerDraft: { holder: "chat", fields: { ".resources": "personalRepositories" } },
  submitComposerDraft: { holder: "chat", fields: { ".resources": "personalRepositories" } },
  updateAgent: {
    holder: "agent",
    fields: {
      ".toolPermissions": "toolRules",
      ".cloudIdentities": "identities",
      ".repositories": "repositories",
      ".editAccess": "editAccess",
    },
  },
  deleteAgent: { holder: "agent", fields: {} },
  deleteBotTemplate: { holder: "agent", fields: {} },
  updateWorkspaceSettings: {
    holder: "workspace",
    fields: {
      ".sessionToolDefaults": "sessionToolDefaults",
      ".sessionAgentDefaults": "sessionAgentDefaults",
      ".slackReactionSummon": "slackReactionSummon",
    },
  },
};

/** New chats and schedules, and what they get unless the call says less. */
const NEW_AGENTS: ReadonlySet<string> = new Set(["createSession", "createScheduledTask"]);
const UNLESS_SAID: readonly AccessValue[] = [
  // Without a list of its own, the default permissions.
  ["permissions", null],
  ["capabilities", "all"],
  ["vaults", { mode: "all" }],
];

/**
 * The tools a new chat, or each chat a schedule starts, gets from this call. A
 * draft gives only what it names: whoever sends it gets the rest anyway.
 */
function newChatTools(id: string, body: Readonly<Record<string, unknown>>): ChatTools | null {
  const builtIn = (from: Record<string, unknown>) => from["firstPartyMcpTools"] ?? null;
  const following = (from: Record<string, unknown>) => ({
    follows: { excludedMcpServerIds: from["excludedMcpServerIds"] },
  });
  if (id === "createSession")
    return {
      // Named, they are all it gets.
      ...(Object.hasOwn(body, "tools") ? {} : following(body)),
      tools: body["tools"],
      builtIn: builtIn(body),
    };
  if (id === "createScheduledTask") {
    const config = parsedArguments(body["agentConfig"]) ?? {};
    const policy = parsedArguments(config["toolPolicy"]);
    return {
      // With a policy too, they come on top of the workspace's.
      ...(policy || !Object.hasOwn(config, "tools") ? following(policy ?? {}) : {}),
      tools: config["tools"],
      builtIn: builtIn(config),
    };
  }
  if (id === "saveNewSessionDraft") {
    const tools = body["toolsProvided"] === false ? undefined : body["tools"];
    const own = builtIn(parsedArguments(body["options"]) ?? {});
    return tools === undefined && own === null
      ? null
      : { tools, ...(own === null ? {} : { builtIn: own }) };
  }
  return null;
}

/**
 * What the call does to the rules that make connector calls ask or block them.
 * A new chat, fork or moved schedule may leave rules of the calling chat, its
 * agent or those above it behind; deleting an agent drops its own.
 */
function keptRules(id: string, body: Readonly<Record<string, unknown>>): AccessValue | null {
  if (id === "createSession") return ["newChatRules", { agentId: body["agentId"] ?? null }];
  if (id === "createScheduledTask") {
    // Runs in a chat that is there already follow that chat's rules, as a message does.
    if (body["runMode"] === "existing_session" && body["targetSessionId"] != null) return null;
    const config = parsedArguments(body["agentConfig"]) ?? {};
    return ["newChatRules", { agentId: config["agentId"] ?? null }];
  }
  if (id === "forkSession") return ["forkedRules", true];
  if (id === "deleteAgent" || id === "deleteBotTemplate") return ["toolRules", []];
  if (id === "updateScheduledTask") {
    const { agentConfig, targetSessionId } = body;
    // A whole configuration replaces the agent too; a patch changes what it names.
    const agentId =
      agentConfig === undefined
        ? parsedArguments(body["agentConfigPatch"])?.["agentId"]
        : (parsedArguments(agentConfig)?.["agentId"] ?? null);
    const runMode = body["runMode"] ?? (targetSessionId ? "existing_session" : undefined);
    return [agentId, runMode, targetSessionId].every((value) => value === undefined)
      ? null
      : ["scheduleRules", { agentId, runMode, targetSessionId }];
  }
  return null;
}

/** The path parameters that name each holder; an agent has an older name too. */
const HOLDER_PARAMETERS = {
  chat: ["sessionId"],
  schedule: ["taskId"],
  agent: ["agentId", "templateId"],
} as const;

/**
 * Actions that can show something to the whole workspace, by what it is and
 * the path parameter that names it. Something new isn't here: it was never private.
 */
const SHOWN: Readonly<Record<string, readonly [WorkspaceAccessShared["kind"], string]>> = {
  updateSessionVisibility: ["chat", "sessionId"],
  forkSession: ["chat", "sessionId"],
  updateFileVisibility: ["file", "fileId"],
  updateWorkspaceArtifactVisibility: ["app", "artifactId"],
  updateEditableArtifactVisibility: ["document", "artifactId"],
  updateAgent: ["agent", "agentId"],
  updateScheduledTask: ["schedule", "taskId"],
  updateChannel: ["project", "channelId"],
  // The older name of an agent.
  updateBotTemplate: ["agent", "templateId"],
  updateEventSource: ["event_source", "sourceId"],
};
/** Body fields without which the call can't be judged, so it asks. */
const MUST_SAY: Readonly<Record<string, string>> = {
  updateSessionVisibility: "visibility",
  updateFileVisibility: "visibility",
  updateWorkspaceArtifactVisibility: "visibility",
  updateEditableArtifactVisibility: "visibility",
  // Left out, a query only managers could run opens to everyone signed in.
  defineSiteSqlQuery: "audience",
};

/** Actions that publish what agents learn, which the person may have chosen to review. */
const PUBLISHES_LEARNING: Readonly<Record<string, "knowledge" | "instructions" | "skills">> = {
  saveKnowledgeEntry: "knowledge",
  archiveKnowledgeEntry: "knowledge",
  restoreKnowledgeEntry: "knowledge",
  reviewKnowledgeEntry: "knowledge",
  saveWorkspaceSkill: "skills",
  removeWorkspaceSkill: "skills",
  restoreWorkspaceSkill: "skills",
  rejectWorkspaceSkill: "skills",
  correctPreferenceRegistry: "skills",
  deactivatePreferenceRegistry: "skills",
  supersedePreferenceRegistry: "skills",
  rejectPreferenceRegistryProposal: "skills",
  activatePreferenceRegistryRevision: "skills",
  activateWorkspaceInstructionPolicyRevision: "instructions",
  rollbackWorkspaceInstructionPolicyRevision: "instructions",
};

/** Actions that change a goal's objective, or answer a change that waits for the person. */
const CHANGES_GOAL: ReadonlySet<string> = new Set([
  "updateGoal",
  "rollbackGoalRevision",
  "applyGoalRevision",
  "rejectGoalRevision",
]);

/** Actions that decide whether a connected tool runs, asks or is blocked. */
const TOOL_PERMISSIONS: Readonly<Record<string, string>> = {
  updateSessionMcpToolPermissions: "permission",
  updateConnectorToolPermissions: "permission",
  updateGitHubActionPolicy: "decision",
};

/** Request fields that decide who pays: a call asks unless every value is one of these. */
const CREDIT_FIELDS: Readonly<Record<string, Readonly<Record<string, readonly unknown[]>>>> = {
  updateVideoGenerationPolicy: {
    ".fundingSource": ["workspace_gateway", "supergrok_subscription"],
  },
  updateWorkspaceSettings: {
    ".allowCreditModels": [false],
    ".transcription.primary.credentialMode": ["byok"],
    ".transcription.fallback.targets[].credentialMode": ["byok"],
  },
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
    "DELETE /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId": ["vault", "vaultId"],
    "POST /v1/workspaces/:workspaceId/rigs/:rigId/versions": ["rig", "rigId"],
    "POST /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId/approval/grants/:grantId/revoke":
      ["vault", "vaultId"],
    "POST /v1/workspaces/:workspaceId/vaults/:vaultId/sync": ["vault", "vaultId"],
    "PATCH /v1/workspaces/:workspaceId/vaults/:vaultId": ["vault", "vaultId"],
    "DELETE /v1/workspaces/:workspaceId/connections/:connectionId/1password": [
      "connection",
      "connectionId",
    ],
    activatePreferenceRegistryRevision: ["skill", "preferenceId"],
    activateRigVersion: ["rig", "rigId"],
    archiveKnowledgeEntry: ["knowledge", "entryId"],
    correctPreferenceRegistry: ["skill", "preferenceId"],
    deactivatePreferenceRegistry: ["skill", "preferenceId"],
    deleteAgent: ["agent", "agentId"],
    deleteBotTemplate: ["agent", "templateId"],
    deleteConnection: ["connection", "connectionId"],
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
    reviewKnowledgeEntry: ["knowledge", "entryId"],
    restoreWorkspaceSkill: ["skill", "skillId"],
    supersedePreferenceRegistry: ["skill", "preferenceId"],
    updateAgent: ["agent", "agentId"],
    updateBotTemplate: ["agent", "templateId"],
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

/** Every value at a path such as ".choice.approvals[].permission"; `undefined` is no value. */
function valuesAt(value: unknown, path: string): unknown[] {
  if (value === undefined) return [];
  if (path === "") return [value];
  if (path.startsWith("[]"))
    return Array.isArray(value) ? value.flatMap((item) => valuesAt(item, path.slice(2))) : [];
  const key = /^\.([^.[]+)/.exec(path)![0];
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? valuesAt((value as Record<string, unknown>)[key.slice(1)], path.slice(key.length))
    : [];
}

/** Every plain value inside one, so a list or object is judged by what it holds. */
function plainValues(value: unknown): unknown[] {
  return value !== null && typeof value === "object"
    ? Object.values(value).flatMap(plainValues)
    : [value];
}

const onlyHolds = (body: unknown, path: string, allowed: readonly unknown[]) =>
  valuesAt(body, path)
    .flatMap(plainValues)
    .every((value) => allowed.includes(value));

const shownToWorkspace = (visibility: unknown) =>
  visibility !== undefined && visibility !== "private";

/** What the server has to find before this call runs, or the reason it asks whatever is found. */
function checksFor(
  id: string,
  path: Readonly<Record<string, unknown>>,
  body: Readonly<Record<string, unknown>>,
  hereWorkspaceId: string,
): WorkspaceAccessCheck[] | WorkspaceAccessAskReason {
  const checks: WorkspaceAccessCheck[] = [];
  const record = changedRecord(id, path, body);
  if (record) checks.push({ kind: "own", record });

  const shows = SHOWN[id];
  const visibility = body["visibility"];
  const required = MUST_SAY[id];
  if (required !== undefined && body[required] === undefined) return "access";
  if (shows && shownToWorkspace(visibility))
    checks.push({ kind: "shared", item: { kind: shows[0], id: String(path[shows[1]]) } });
  if (id === "updateFileReach") {
    const reach = body["reachWorkspaceIds"];
    if (!Array.isArray(reach) || reach.some((workspaceId) => workspaceId !== hereWorkspaceId))
      return "outside";
  }

  const compared = COMPARED_FIELDS[id];
  const wants = Object.entries(compared?.fields ?? {})
    .flatMap(([field, name]) => valuesAt(body, field).map((value): AccessValue => [name, value]))
    .filter(givesAccess);
  for (const given of NEW_AGENTS.has(id) ? UNLESS_SAID : [])
    if (!wants.some(([name]) => name === given[0])) wants.push(given);
  const tools = newChatTools(id, body);
  if (tools) wants.push(["chatTools", tools]);
  const rules = keptRules(id, body);
  if (rules) wants.push(rules);
  const reachesOrganization = wants.some(
    ([name, value]) =>
      name === "permissions" &&
      WORKSPACE_ACCESS_WITHHOLDS.some((permission) => plainValues(value).includes(permission)),
  );
  // A new chat or schedule of such a power is given it anew, whoever has it already.
  if (compared?.holder === "own_chat" && reachesOrganization) return "access";
  if (compared && wants.length > 0) {
    const { holder: kind } = compared;
    const holder: WorkspaceAccessHolder =
      kind === "own_chat" || kind === "workspace"
        ? { kind }
        : {
            kind,
            id: String(HOLDER_PARAMETERS[kind].map((name) => path[name]).find((each) => each)),
          };
    checks.push({ kind: "within", holder, wants });
  }

  const permission = TOOL_PERMISSIONS[id];
  if (permission !== undefined && body[permission] !== "block") {
    if (body[permission] !== "ask") return "access";
    const connectionId = body["connectionId"];
    checks.push({
      kind: "nothing_blocked",
      connectionId: typeof connectionId === "string" ? connectionId : null,
    });
  }

  const learning =
    id === "updateWorkspace" && body["agentInstructions"] !== undefined
      ? "instructions"
      : PUBLISHES_LEARNING[id];
  if (learning) checks.push({ kind: "automatic", learning });
  // Pausing or resuming a goal leaves its objective as it is.
  if (CHANGES_GOAL.has(id) && !(id === "updateGoal" && body["status"] !== undefined))
    checks.push({
      kind: "goal",
      sessionId: String(path["sessionId"]),
      ...(body["mutationPolicy"] !== undefined ? { mutationPolicy: body["mutationPolicy"] } : {}),
    });
  return checks;
}

const CHECK_REASONS: Readonly<Record<WorkspaceAccessCheck["kind"], WorkspaceAccessAskReason>> = {
  own: "person_or_organization",
  shared: "access",
  within: "access",
  nothing_blocked: "access",
  automatic: "approval",
  goal: "approval",
};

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
  call: { pathParameters?: unknown; query?: unknown; body?: unknown },
  hereWorkspaceId: string,
): WorkspaceAccessDecision {
  const asks = (reason: WorkspaceAccessAskReason) => ({ runs: false, reason }) as const;
  const path = parsedArguments(call.pathParameters) ?? {};
  if (namedWorkspace(entry, path, hereWorkspaceId) !== hereWorkspaceId) return asks("outside");
  if (appActionCallCarriesSecrets(entry, call.body)) return asks("secret");
  // A read, or opening a checkout page, which is its own confirmation.
  if (!appActionChangesState(entry) || !appActionNeedsConfirmation(entry)) return { runs: true };
  if (entry.path !== IN_WORKSPACE && !entry.path.startsWith(`${IN_WORKSPACE}/`))
    return asks("outside");
  for (const [reason, actions] of Object.entries(WORKSPACE_ACCESS_ASKS))
    if (actions.has(entry.id)) return asks(reason as keyof typeof WORKSPACE_ACCESS_ASKS);
  if (!WORKSPACE_ACCESS_RUNS.has(entry.id)) return asks("unclassified");
  const body = parsedArguments(call.body) ?? {};
  // A message runs; an answer to a waiting approval or question is a person's.
  if (entry.id === "sendEvent" && body["type"] !== "user.message") return asks("approval");
  // An item in a vault can be restored, unless it is deleted for good.
  if (parsedArguments(call.query)?.["permanent"] !== undefined) return asks("secret");
  if ((ACCESS_FIELDS[entry.id] ?? []).some((field) => appActionBodyFills(body, field)))
    return asks("access");
  const holds = (fields: Readonly<Record<string, readonly unknown[]>> | undefined) =>
    Object.entries(fields ?? {}).every(([field, allowed]) => onlyHolds(body, field, allowed));
  if (!holds(NARROWING_VALUES[entry.id])) return asks("access");
  const owner = body[OWNER_FIELDS[entry.id] ?? ""];
  if (
    !holds(CREDIT_FIELDS[entry.id]) ||
    namesOrganization(body) ||
    owner === "user" ||
    owner === "personal"
  )
    return asks("person_or_organization");
  const checks = checksFor(entry.id, path, body, hereWorkspaceId);
  if (typeof checks === "string") return asks(checks);
  return checks.length === 0 ? { runs: true } : { ...asks(CHECK_REASONS[checks[0]!.kind]), checks };
}

/**
 * The decision once the server has looked up what it depends on. `holds` says
 * whether one check does; a lookup that fails asks.
 */
export async function settledWorkspaceAccess(
  decision: WorkspaceAccessDecision,
  holds: (check: WorkspaceAccessCheck) => Promise<boolean>,
): Promise<WorkspaceAccessDecision> {
  if (decision.runs || !decision.checks) return decision;
  for (const check of decision.checks)
    if (!(await holds(check).catch(() => false)))
      return { runs: false, reason: CHECK_REASONS[check.kind] };
  return { runs: true };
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
  const { id, pathParameters, query, body } = call;
  const entry = typeof id === "string" ? findAppAction(id) : undefined;
  if (!entry || entry.browserOnly) return null;
  return workspaceAccessDecision(entry, { pathParameters, query, body }, hereWorkspaceId);
}

/** Whether the action's answer shows a secret, which then stands in the chat. */
export function appActionCallShowsSecret(args: unknown): boolean {
  const id = parsedArguments(args)?.["id"];
  const entry = typeof id === "string" ? findAppAction(id) : undefined;
  return (entry?.secretFields ?? []).some((field) => !field.startsWith("request"));
}

/** The workspace a call starts a new top-level chat or a fork in, or null when it starts none. */
export function appActionNewChatWorkspace(args: unknown, hereWorkspaceId: string): string | null {
  const call = parsedArguments(args);
  if (call?.["id"] !== "createSession" && call?.["id"] !== "forkSession") return null;
  const path = call["pathParameters"];
  const named =
    path !== null && typeof path === "object"
      ? (path as Record<string, unknown>)["workspaceId"]
      : undefined;
  return typeof named === "string" && named ? named : hereWorkspaceId;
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

/** Whether a call of this one of Opengeni's own tools can name another workspace. */
export function reachesOtherWorkspaces(toolName: string): boolean {
  return Object.hasOwn(OTHER_WORKSPACE_TOOLS, toolName);
}

/** What a tool call on another workspace reaches there; null for any other call. */
export type OtherWorkspaceToolCall = {
  toolName: string;
  /** The other workspace's id, or "all" for every workspace the person can use. */
  workspaceId: string;
  /** The one chat it names, if it names just one, and the argument that names it. */
  sessionId?: string;
  sessionArgument?: "sessionId" | "targets";
  /** What the call does, for the card's question. */
  what: string;
};

export function otherWorkspaceToolCall(
  toolName: string,
  args: unknown,
  hereWorkspaceId: string,
): OtherWorkspaceToolCall | null {
  const what = reachesOtherWorkspaces(toolName) ? OTHER_WORKSPACE_TOOLS[toolName] : undefined;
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
    ...(typeof sessionId === "string"
      ? {
          sessionId,
          sessionArgument: typeof call["sessionId"] === "string" ? "sessionId" : "targets",
        }
      : {}),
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

/** These ask about a workspace, not one of its chats. */
const asksOfWorkspace = (call: OtherWorkspaceToolCall) =>
  call.toolName === "sessions_list" || call.toolName === "decision_card";

/**
 * Paths of the ids that question already names, so its card needn't list them.
 * An id stays listed when its name wasn't read, is only what a chat without a
 * title is called, or was too long to quote whole.
 */
export function otherWorkspaceToolNamedArguments(
  call: OtherWorkspaceToolCall,
  targets?: AppActionTargets,
): string[] {
  if (call.workspaceId === "all") return ["/workspaceId"];
  const named = (parameter: string) => {
    if (!targets || targets[parameter]?.unnamed) return false;
    const label = appActionTargetLabel(targets, parameter);
    // Two long names may differ only in what was cut off.
    return label !== undefined && !label.endsWith("…");
  };
  return [
    ...(call.sessionArgument && !asksOfWorkspace(call) && named("sessionId")
      ? [`/${call.sessionArgument}`]
      : []),
    ...(named("workspaceId") ? ["/workspaceId"] : []),
  ];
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
  if (asksOfWorkspace(call)) return `${call.what} in ${where}?`;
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

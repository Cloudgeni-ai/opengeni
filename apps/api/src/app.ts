import { observedSdkVersion } from "./http/sdk-version";
import {
  emailSignInChallengeRequired,
  oauthSignupChallengeVerified,
  runWithSignupChallenge,
  verifyEmailSignInChallenge,
  verifySignupChallenge,
  verifySocialSignupChallenge,
} from "./auth/signup-challenge";
import {
  heedeoClientConfig,
  heedeoKeysConfigured,
  heedeoOAuthState,
  heedeoSignupRequestFrom,
  heedeoToken,
  heedeoTokenFromOAuthState,
  runWithHeedeoSignup,
} from "./auth/heedeo-signup";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";

import { registerClaudeSubscriptionAccountRoutes } from "./routes/claude-subscription-accounts";
import { registerSubscriptionUsagePoolRoutes } from "./routes/subscription-usage-pool";
import { isPreparedMcpConnectPath } from "./prepared-mcp-permissions";
import { registerWorkspaceModelProviderRoutes } from "./routes/workspace-model-providers";
import { registerClaudeSubscriptionOAuthRoutes } from "./routes/claude-subscription-oauth";
import { registerConnectCallbackReturns } from "./integrations/connect-callback-return";
import { registerFeedbackRoutes } from "./routes/feedback";
import { registerAgentCallRoutes } from "./routes/agent-calls";
import { registerInboxRoutes } from "./routes/inbox";
import { registerWorkspaceIntegrationRoutes } from "./routes/workspace-integrations";
import { registerOrganizationIntegrationRoutes } from "./routes/organization-integrations";
import {
  resolveWorkspaceToolTarget,
  invokeWorkspaceToolTarget,
  approveWorkspaceToolTarget,
  describeWorkspaceSiteToolConsent,
  describeWorkspaceSiteToolReadiness,
  describeWorkspaceSiteToolSetup,
  resetWorkspaceSiteToolAllowances,
  resolveWorkspaceToolManifest,
} from "./workspace-tool-target";
import type { TargetAuthorityFence } from "./workspace-tool-target-fence";
import { recordWorkspaceToolTargetOperation } from "./workspace-tool-gateway-observability";
import {
  CLIENT_ERRORS_PATH,
  isClientErrorReportRequest,
  registerClientErrorRoutes,
} from "./routes/client-errors";
import {
  ANALYTICS_CONSENT_PATH,
  isAnalyticsConsentReportRequest,
  registerAnalyticsConsentRoutes,
} from "./routes/analytics-consent";
import { codemodeSessionRequest } from "./codemode";

import { siteFrameGuard } from "./site-frame-guard";
import { registerSiteSessionAccessRoutes } from "./routes/site-session-access";
import { SiteDataUnsupportedError } from "@opengeni/contracts/site-session-http";
import { OPENGENI_BROWSER_RESPONSE_HEADERS } from "@opengeni/contracts/browser-response-headers";
import {
  SiteSessionPathError,
  OrganizationIntegrationDeniedError,
  normalizeOrganizationAccessPolicy,
  REGION_RESTRICTED,
  REGION_RESTRICTED_MESSAGE,
  type DictationModelOption,
} from "@opengeni/contracts";
import {
  declaredRejectionReason,
  delegatedRequestLogAttributes,
  httpRejectionFactsFromEnvelope,
  httpRejectionFactsFromError,
  readRejectionEnvelope,
  rejectedCallerLogAttributes,
  rejectedTargetLogAttributes,
  type HttpRejectionFacts,
} from "./http/rejection-telemetry";
import {
  interactionFailureReasonFromError,
  observeInteractionRouteOutcome,
} from "./interaction-metrics";
import {
  isOAuthCallbackRoute,
  observeConnectAttemptTransition,
  observeOAuthCallback,
} from "./integration-connect-metrics";
import { registerModelConnectionAccessRoutes } from "./routes/model-connection-access";
import {
  codeSearchDeploymentPolicy,
  CLAUDE_CONNECTION_KINDS,
  agentConfigDeploymentPolicy,
  azureOpenAIDeploymentIdentityAvailable,
  canonicalPublicOrigin,
  configuredAllowedReasoningEfforts,
  environmentsEncryptionKeyBytes,
  landingOriginEntries,
  orgAgentsEnabledForAccount,
  resolveFirstPartyDelegationVerificationSecrets,
  resolveBetterAuthVerificationSecrets,
  selectableFirstPartyMcpToolPolicy,
  UnsupportedLatencyModeError,
  voiceInputPricingIssues,
  type Settings,
  type FirstPartyMcpToolPolicySettings,
} from "@opengeni/config";
import { configureSecretRedactionKey } from "@opengeni/vaults";
import {
  AGENT_CAPABILITY_IDS,
  ClientConfig,
  CodemodeCallRequest,
  ErrorEnvelope,
  OPENGENI_API_CONTRACT_HEADER,
  OPENGENI_API_CONTRACT_REVISION,
  OPENGENI_CORRELATION_HEADER,
  resolveAgentToolFamilies,
  VOICE_INPUT_ACCEPTED_MIME_TYPES,
  WorkspaceVoiceInputSettings,
  TRANSCRIPTION_PROVIDER_SEGMENT_SECONDS,
  ToolGatewayApprovalRequest,
  ToolGatewayCallRequest,
  ToolGatewayResolveRequest,
  ToolGatewayInvokeRequest,
  ToolGatewayTargetApprovalRequest,
  ToolGatewaySiteConsentRequest,
  ToolGatewaySiteReadinessRequest,
  ToolGatewaySiteSetupRequest,
  ToolGatewaySiteAllowancesResetRequest,
  ToolGatewayManifestRequest,
  type AccessGrant,
  type ClientAgentConfig,
  type ClientSitesConfig,
  type ErrorCode,
  type FirstPartyMcpToolName,
  type Session,
  API_MAX_REQUEST_BODY_BYTES,
} from "@opengeni/contracts";
import {
  createDocumentServices,
  getDocumentForIndexing,
  indexDocumentNow,
  type DocumentServices,
} from "@opengeni/documents";
import {
  CodemodeOperationConflictError,
  CodemodeOperationNotExecutableError,
  CodemodePayloadTooLargeError,
  CodemodeOperationLimitError,
  CodemodeToolApprovalRequiredError,
  CodemodeToolNotInCatalogError,
  ConnectAttemptConflictError,
  ConnectAttemptNotFoundError,
  configureChildLifecycleNotices,
  configurePolicyPredecessorResolver,
  configureStoredCommandOutputRedaction,
  configureCodeSearchDeploymentPolicy,
  configureWorkspaceControlRequestLockTimeoutMs,
  setConnectAttemptTransitionObserver,
  dbSql,
  getManagedAuthSessionSetSnapshot,
  getWorkspaceSettings,
  loadWorkspaceModelCatalogInputs,
  reapManagedAuthIsolatedSessions,
  reapExpiredManagedAuthSessionSets,
  resolveSessionAdminAuthority,
  sessionToolFacts,
  rlsContextForWorkspace,
  SessionRepositoryRemovedError,
  withSubscriptionAccountAdministrators,
  ambientBillingOrigin,
  withBillingOriginOverride,
  getOrganizationMcpConnectionSettings,
  updateOrganizationMcpConnectionSettings,
  admitMcpConnectionRateLimit,
  type OrganizationMcpConnectionSettings,
  readHeedeoSignupMode,
  RUNTIME_DATABASE_READINESS_TTL_MS,
} from "@opengeni/db";
import { requireSessionEventDurableFanoutCapability } from "@opengeni/events";
import { githubAppBotIdentityWarnings } from "@opengeni/github";
import {
  createObservability,
  errorCauseAttributes,
  errorCauseMessage,
  failureDiagnostic,
  withTraceContext,
  withMcpTelemetry,
} from "@opengeni/observability";
import { createObjectStorage, objectStorageMaxObjectBytes } from "@opengeni/storage";
import { createApiMcpTransport } from "./mcp/transport";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { handleMcpRequestWithClientAbort } from "./mcp/request-abort";
import {
  callingWorkspaceContentFlowGuard,
  requireCallingWorkspaceContentExchange,
} from "./mcp/workspace-content-flow";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { compress } from "hono/compress";
import { cors } from "hono/cors";
import { getCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import {
  CONSOLE_CONTENT_SECURITY_PATH,
  consoleContentSecuritySources,
  type ConsoleContentSecuritySources,
} from "./http/console-content-security";
import { registerImageProxyRoutes } from "./routes/image-proxy";
import {
  ApiHttpError,
  agentConfigHttpError,
  allowanceExhaustedHttpError,
  insufficientCreditsHttpError,
  DATABASE_CONTENTION_ERROR_DETAIL_CODE,
  DATABASE_UNAVAILABLE_ERROR_DETAIL_CODE,
  apiErrorRetryAfterSeconds,
  databaseContentionHttpError,
  databaseUnavailableHttpError,
  modelPolicyRefusedHttpError,
  modelUnavailableHttpError,
  githubRepositoryUnavailableHttpError,
  connectionAccountSelectionHttpError,
  regionRestrictedHttpError,
  authenticationRequiredHttpError,
  missingPermissionHttpError,
  sessionMissingHttpError,
  scheduledTaskTargetAccessHttpError,
  scheduledTaskSyncHttpError,
  sessionUsageLimitHttpError,
  workspaceControlBusyHttpError,
} from "./http/api-error";
import {
  isNativeIosRequest,
  neutralPurchaseRefusalMessage,
} from "./http/native-purchase-presentation";
import {
  isRequestBodyValidationError,
  parseRequestBody,
  requestBodyValidationHttpError,
  tagRequestJsonParseErrors,
} from "./http/request-body";
import { invalidPathIdentifierHttpError } from "./http/path-identifier";
import { replaceTrustedClientAddressHeader } from "./http/request-source";
import {
  managedAuthCookieNames,
  resignRetiredManagedAuthCookies,
} from "./auth/managed-auth-secret-rotation";
import { HTTP_REQUEST_CHILD_SPAN_LIMIT, requestSpanTraceParent } from "./http/request-trace";
import { unmatchedRoute } from "./http/unmatched-route";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  boundedRegisteredRouteLabel,
  registeredHandlerRoutePath,
} from "./http/registered-route-label";
import type { ApiRouteDeps, AppDependencies } from "@opengeni/core";
import {
  createGitHubSkillSourceClient,
  readSkillRepository,
  setSetupReadinessMetricsSink,
  setGitHubAppBindingReader,
} from "@opengeni/core";
import {
  eventTriggersEnabled,
  PersonalWorkspacesOffError,
  requestBillingOrigin,
  sessionUsageLimitsProducerEnabled,
  stampRequestBillingOrigin,
  configureBillingLegacyAccounts,
  fundedBillingOrigin,
  ownModelFunding,
  connectedSubscriptionsRefusedForOrigin,
} from "@opengeni/core";
import {
  ManagedAuthActorLeaseOutcomeUnknownError,
  hasPermission,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireFreshAccessGrant,
  accountScopedApiKeyWorkspaceAuthority,
  requireAccessContext,
  requirePermission,
  releaseManagedAuthRequestActorLease,
  deploymentPolicyPredecessorResolver,
  resolveCatalogSettings,
  resolveWorkspaceCatalogSettings,
  resolveCallerWorkspaceModelSelections,
  resolveDefaultSessionModelForSelections,
  inferenceFeatureAvailability,
  inferenceFeatureRegionRestricted,
  settingsWithInferenceResidency,
  selectDefaultSessionModel,
  isWorkspaceModelAdmissible,
  resolveWorkspaceModelSelection,
  validateManagedAuthRequestActorLease,
  requireSessionAuthorization,
  SessionAuthorizationDeniedError,
  withSessionAuthorizationReadReuse,
  SessionAuthorizationUnavailableError,
  createUserPresenceRecorder,
  registerProductUsageMetricBaselines,
  stampPersonalApiKeyRequest,
  resolveAccountAdminAuthorizationStamp,
  verifiedDelegatedHumanAuthorizationForRequest,
  browserExtension,
} from "@opengeni/core";
import { createManagedAuthNewSignupsGate } from "./auth/new-signups-gate";
import { createDatabaseFirstAccountSetupGate } from "./auth/first-account-setup";
import {
  createManagedAuth,
  isolatedManagedAuthOAuthCallbackRequest,
  managedAuthRequiresEmailVerification,
  managedAuthNewSignupsPausedResponse,
  managedAuthOAuthReturnMatches,
  resolveManagedAuthOAuthAttempt,
  managedAuthPublicOrigins,
  findManagedAuthOAuthState,
} from "./auth/managed-auth";
import {
  adoptManagedAuthSession,
  MANAGED_AUTH_SESSION_SET_COOKIE,
  ManagedAuthActorChangeError,
  managedAuthCsrfHash,
  managedAuthDerivedUuid,
  managedAuthSecretRequestDigest,
  managedAuthSha256,
} from "@opengeni/core/managed-auth-session-sets";
import { createBetterAuthSessionAdapter } from "./auth/managed-auth-session-adapter";
import {
  currentManagedAuthCreatedSessionId,
  runManagedAuthAttempt,
  runManagedAuthDiscardedProviderSession,
  runManagedAuthProvider,
} from "./auth/managed-auth-attempt-context";
import { createManagedEmailTransport } from "./auth/managed-email";
import { startManagedSignInNotificationDelivery } from "./auth/managed-sign-in-notifications";
import { startBillingAutoTopUpMaintenance } from "./billing-auto-top-up-maintenance";
import { startEntraSsoChecks } from "./auth/entra-sso-recheck";
import { registerEntraSsoRoutes } from "./routes/entra-sso";
import {
  assertManagedEmailTransportMetadata,
  assertOrganizationUserSetupQueryTransportConfigured,
} from "./auth/organization-user-setup";
import { createApiSandboxClient, makeResumeBoxById } from "./sandbox/access";
import {
  buildOpenGeniMcpProtocolServer,
  buildOpenGeniMcpServer,
  isOpenGeniMcpProtocolOnlyMessage,
  mcpMessageNeedsSlackBotAvailability,
  resolveSlackBotToolAvailability,
} from "./mcp/server";
import { isAgentSetupChat } from "./mcp/agent-setup-tools";
import {
  buildWorkspaceToolGatewayMcpServer,
  approveWorkspaceToolGatewayCall,
  callWorkspaceToolGatewayForCaller,
  grantUsesAttemptScopedMcp,
  prepareAttestedWorkspaceToolGateway,
  prepareMcpOAuthWorkspaceToolGateway,
  prepareWorkspaceToolGateway,
  prepareWorkspaceToolGatewayForMcpRequest,
  requireWorkspaceToolApprovalAuthorization,
  workspaceToolGatewayDeclarations,
  workspaceToolGatewayServerTiming,
} from "./workspace-tool-gateway";
import { createWorkspaceToolGatewayCatalogAttestations } from "./workspace-tool-gateway-attestations";
import { recordWorkspaceToolGatewayPreparation } from "./workspace-tool-gateway-observability";
import {
  isMcpOAuthProtocolPostRequest,
  isMcpOAuthResourcePath,
  mcpOAuthAuthenticateHeader,
  mcpOAuthBearerToken,
  ORGANIZATION_MCP_PATH,
  registerMcpOAuthRoutes,
  resolveMcpOAuthRouteAccess,
  resolveOrganizationMcpOAuthAccess,
} from "./mcp-oauth";
import { buildOrganizationMcpServer, type OrganizationMcpCaller } from "./organization-mcp";
import { claimsStoredApproval } from "./mcp/stored-approval-claim";
import { createSharedConnectionRateLimiter } from "./mcp/connection-rate-limit";
import type { ActionAuditProvenance } from "./http/disconnect-audit-actor";
import {
  CodemodeAuthorityError,
  CodemodeCatalogNotReadyError,
  CodemodeCatalogStaleError,
  isCodemodeGrant,
  readCodemodeOperation,
  requireActiveCodemodeCatalog,
  submitAndDispatchCodemodeCall,
} from "./codemode";
import { boundedMcpRequest, McpPayloadTooLargeError } from "@opengeni/runtime/mcp-network";
import {
  BrowserControlProtocolError,
  BrowserControlTransportError,
} from "@opengeni/runtime/sandbox";
import { requireAccessKey } from "./http/auth";
import {
  publicListenerServesMetrics,
  registerPrometheusMetricsRoute,
  automationRunMetrics,
} from "./http/metrics-listener";
import { allowedCorsOrigin } from "./http/cors";
import {
  createLocalBrowserBoundary,
  createLocalCorsOriginPolicy,
  localBrowserRequestHost,
  markLocalInternalDispatch,
} from "./http/local-browser-boundary";
import {
  agentAttemptStaleHttpError,
  alongsideAuthorization,
  billingOriginForAccessGrant,
  requireLiveAgentAttemptGrant,
  withAccessGrantSessionRlsContext,
} from "./access-grant-rls";
import { registerCapabilityRoutes } from "./routes/capabilities";
import { registerCatalogAssetRoutes } from "./routes/catalog-assets";
import { registerAppAssetRoutes } from "./routes/app-assets";
import { registerSessionAvatarImageRoutes } from "./routes/session-avatar-image";
import { registerCodexRoutes } from "./routes/codex";
import { registerOrganizationModelProviderRoutes } from "./routes/organization-model-providers";
import { registerOrganizationDeploymentModelPriceRoutes } from "./routes/organization-deployment-model-prices";
import { registerOrganizationCompatibleModelEndpointRoutes } from "./routes/organization-compatible-model-endpoints";
import { registerOrganizationAnthropicApiKeyRoutes } from "./routes/organization-anthropic-api-keys";
import { registerOrganizationModelDefaultsRoutes } from "./routes/organization-model-defaults";
import { registerOrganizationInstructionPolicyRoutes } from "./routes/organization-instruction-policy";
import {
  registerModelAccountSettingsRoutes,
  subscriptionSettingsLockedHttpError,
} from "./routes/model-account-settings";
import { registerModelAccountChoiceRoutes } from "./routes/model-account-choice";
import { registerSessionAdminAccessRoutes } from "./routes/session-admin-access";
import { registerSecretRedactionRoutes } from "./routes/secret-redactions";
import { registerOrganizationIntegrationPolicyRoutes } from "./routes/organization-integration-policy";
import { registerOrganizationConnectorRoutes } from "./routes/organization-connectors";
import { registerSuperGrokRoutes } from "./routes/supergrok";
import { registerAntigravityRoutes } from "./routes/antigravity";
import { registerConnectionRoutes } from "./routes/connections";
import { registerNangoRoutes } from "./routes/nango";
import { registerWorkspaceModelKeyPriceRoutes } from "./routes/workspace-model-key-prices";
import { registerVaultProviderRoutes, vaultProviderRegistryFor } from "./routes/vault-providers";
import { registerConnectRoutes } from "./routes/connect";

import { registerExternalIdentityLinkRoutes } from "./routes/external-identity-links";
import { registerDocumentRoutes } from "./routes/documents";
import { registerKnowledgeRoutes } from "./routes/knowledge";
import { registerEnrollmentRoutes } from "./routes/enrollments";
import { registerMachineRoutes } from "./routes/machines";
import { registerMemorySlackPublicationRoutes } from "./routes/memory-slack-publications";
import { registerVaultRoutes } from "./routes/vaults";
import { registerCredentialProfileRoutes } from "./routes/credential-profiles";
import { registerFileRoutes } from "./routes/files";
import { registerApiKeyRoutes } from "./routes/api-keys";
import { registerOrganizationMcpConnectionRoutes } from "./routes/organization-mcp-connections";
import { registerPersonalApiKeyRoutes } from "./routes/personal-api-keys";
import { registerOrganizationServiceAccountRoutes } from "./routes/organization-service-accounts";
import { registerBillingRoutes } from "./routes/billing";
import { registerBrowserIdentityRoutes } from "./routes/browser-identities";
import { registerBrowserSessionRoutes, type BrowserHoldRenewal } from "./routes/browser-sessions";
import { registerComputerSessionRoutes } from "./routes/computer-sessions";
import { createVaultInteractionSecretsPort } from "./interaction-secrets-vault";
import { registerGitHubRoutes } from "./routes/github";
import { registerPersonalGitHubRoutes } from "./routes/personal-github";
import {
  isPersonalGitHubGitBrokerRequest,
  registerPersonalGitHubGitBrokerRoutes,
} from "./routes/personal-github-git-broker";
import {
  isPersonalGitHubGatewayRequest,
  registerPersonalGitHubGatewayRoutes,
} from "./routes/personal-github-gateway";
import { registerDesktopDistributionRoutes } from "./routes/desktop-distribution";
import { registerInstallRoutes } from "./routes/install";
import { registerApiIntegrationRoutes } from "./routes/api-integrations";
import { registerIntegrationFacetRoutes } from "./routes/integration-facets";
import { registerInteractionResourceRoutes } from "./routes/interaction-resources";
import { registerPluginRoutes } from "./routes/plugins";
import { registerSkillRoutes } from "./routes/skills";
import { registerChannelRoutes } from "./routes/channels";
import { registerSidebarLayoutRoutes } from "./routes/sidebar-layout";
import { registerRigRoutes } from "./routes/rigs";
import { registerScheduledTaskRoutes } from "./routes/scheduled-tasks";
import { registerWorkspaceAttentionRoutes } from "./routes/workspace-attention";
import { registerEventSourceRoutes } from "./routes/event-sources";
import { registerAutomationTemplateRoutes } from "./routes/automation-templates";
import { registerAgentRoutes } from "./routes/agents";
import { registerBotTemplateRoutes } from "./routes/bot-templates";
import { registerRecordingRoutes } from "./routes/recordings";
import { registerSessionRoutes } from "./routes/sessions";
import { registerSessionShareLinkRoutes } from "./routes/session-share-links";
import { registerSessionLinkRoutes } from "./routes/session-links";
import { registerSessionLinkPullRequestRoutes } from "./routes/session-link-pull-request";
import {
  archivedSessionImportErrorResponse,
  isSessionHistoryImportRequest,
  registerSessionHistoryImportRoutes,
} from "./routes/session-history-imports";
import { registerSocialRoutes } from "./routes/social";
import { registerWorkspaceRoutes } from "./routes/workspaces";
import { registerPersonalInstructionRoutes } from "./routes/personal-instructions";
import { registerUsageAllowanceRoutes } from "./routes/usage-allowances";
import { registerWorkspaceInstructionPolicyRoutes } from "./routes/workspace-instruction-policies";
import { registerWorkspaceLearningRoutes } from "./routes/workspace-learning";
import { registerCompanyProfileRoutes } from "./routes/company-profile";
import { registerCompanyBrainRoutes } from "./routes/company-brain";
import { registerSlackTaskPolicyRoutes } from "./routes/slack-task-policy";
import { registerSlackBotAccessRoutes } from "./routes/slack-bot-access";
import { registerTeamsBotReachRoutes } from "./routes/teams-bot-reach";
import { registerSlackAgentRoutes } from "./routes/slack-agents";
import { registerSlackAgentUpdateRoutes } from "./routes/slack-agent-updates";
import { registerWorkspaceStateRoutes } from "./routes/workspace-state";
import { registerWorkspaceArtifactRoutes } from "./routes/workspace-artifacts";
import { isSiteDataFileUploadRequest, registerSiteDataRoutes } from "./routes/site-data";
import { registerAppSyncRoutes } from "./routes/app-sync";
import { registerAppWebhookRoutes } from "./routes/app-webhooks";
import { registerAppServerRoutes } from "./routes/app-server";
import { registerSitePublishingRoutes } from "./routes/site-publishing";
import { configuredSitesDomain } from "./site-publishing/service";
import { registerSiteRuntimeRoutes } from "./routes/site-runtime";
import { registerArtifactCatalogRoutes } from "./routes/artifact-catalog";
import { registerSiteSqlRoutes } from "./routes/site-sql";
import { registerAppPackageRoutes } from "./routes/app-packages";
import { registerAppTemplateRoutes } from "./routes/app-templates";
import { setAppSyncHooks } from "./app-packages/syncs";
import { APP_PACKAGE_SYNC_HOOKS } from "./app-sync/package-hooks";
import { registerPreferenceRegistryRoutes } from "./routes/preference-registry";
import { registerInsightsRoutes } from "./routes/insights";
import { registerInsightsUsageRoutes } from "./routes/insights-usage";
import { registerTranscriptionRoutes } from "./routes/transcriptions";
import { registerChatCompletionRoutes } from "./routes/chat-completions";
import { registerDecisionRoutes } from "./routes/decisions";
import { createDecisionCallService } from "./model-calls/decisions";
import { createModelCallService } from "./model-calls/service";
import { registerEditableArtifactRoutes } from "./routes/editable-artifacts";
import { registerSessionArtifactAssociationRoutes } from "./routes/session-artifact-associations";
import { registerVideoGenerationRoutes } from "./routes/video-generation";
import { registerCanonicalHumanIdentityRoutes } from "./routes/canonical-human-identities";
import { registerOrganizationMembershipRoutes } from "./routes/organization-memberships";
import { adminStepUpGuard } from "./auth/admin-step-up";
import { registerOrganizationSessionRoutes } from "./routes/organization-sessions";
import { registerOrganizationAgentRoutes } from "./routes/organization-agents";
import { registerConsoleRoutes } from "./routes/console";
import { registerOrganizationRecoveryRoutes } from "./routes/organization-recovery";
import { registerManagedOnboardingRoutes } from "./routes/managed-onboarding";
import {
  registerManagedSignInMethodRoutes,
  handleManagedSignInConnectCallback,
} from "./routes/managed-sign-in-methods";
import { ManagedSignInProvider } from "@opengeni/contracts/managed-sign-in-methods";
import {
  appleCallbackProviderRequest,
  managedSocialClientId,
  redirectAppleFormPost,
} from "./auth/apple-sign-in";
import {
  managedPasskeySignInOffered,
  managedPasskeySignUpOffered,
  registerManagedPasskeyRoutes,
} from "./routes/managed-passkeys";
import { registerNativeAppAuthRoutes } from "./routes/native-app-auth";
import {
  registerAiProcessingConsentRoutes,
  requireAiProcessingConsent,
} from "./routes/ai-processing-consent";
import { registerAccountDeletionRoutes } from "./routes/account-deletion";
import { registerAppearanceRoutes } from "./routes/appearance";
import { registerModelPickerPreferencesRoutes } from "./routes/model-picker-preferences";
import { registerConsoleSignInRoutes } from "./routes/console-sign-in";
import { registerOfficeWorkbookRoutes } from "./routes/office-workbooks";
import {
  DISPLAY_IDENTITY_PATH,
  registerManagedAuthSessionSetRoutes,
  requireManagedAuthProviderRouteAllowed,
  scrubManagedAuthProviderResponse,
} from "./routes/managed-auth-session-sets";
import { registerUserResourceAuthorityRoutes } from "./routes/user-resource-authorities";
import { projectClientModel, withRegionAvailability } from "./model-catalog";
import {
  createSpeechToTextDeployment,
  createTranscriptionService,
} from "@opengeni/core/transcription-service";
import { createFfmpegTranscriptionSegmenter } from "@opengeni/core/transcription-service";
import { registerTeamsBotRoutes } from "./integrations/teams-bot";
import { registerSlackInteractionRoutes } from "./integrations/slack-interactions";
import { resolveSignedStateSecret } from "./signed-state-secret";
import { githubAppBoundReader } from "./github-access";
import { createMessageNamedRepositoryResolver } from "./message-named-repositories";

export { allowedCorsOrigin } from "./http/cors";

export type {
  ApiRouteDeps,
  AppDependencies,
  DocumentIndexClient,
  ObjectStorageDependency,
  SessionWorkflowClient,
} from "@opengeni/core";
export {
  mergeResourceRefs,
  mergeToolRefs,
  normalizeResources,
  validateFileResources,
  validateGitHubRepositorySelection,
  validateGitHubRepositorySelectionShape,
  validateGitHubRepositorySelectionShapes,
  validateToolRefs,
  withDefaultEnabledCapabilityMcpTools,
} from "@opengeni/core";
export { workflowIdForSession } from "@opengeni/core";
import { nangoBackendsFor, nangoReplacedSocialProviders } from "@opengeni/core";
import type { Observability } from "@opengeni/observability";

export { replaySessionEvents, sseSessionStream, sseWorkspaceControlStream } from "./http/sse";

export { API_MAX_REQUEST_BODY_BYTES };
const managedAuthReaperDatabases = new WeakSet<object>();
const MANAGED_AUTH_REAPER_INTERVAL_MS = 60_000;

/** Effective Hono bodyLimit — API JSON ceiling or voice multipart + multipart overhead. */
export function apiRequestBodyLimitBytes(settings: {
  voiceInputMaxSizeBytes: number;
  voiceInputResumableMaxChunkSizeBytes?: number;
}): number {
  return Math.max(
    API_MAX_REQUEST_BODY_BYTES,
    settings.voiceInputMaxSizeBytes + 64 * 1024,
    (settings.voiceInputResumableMaxChunkSizeBytes ?? 0) + 64 * 1024,
  );
}
const API_PUBLIC_ERROR_MESSAGE_MAX_BYTES = 512;

export function createApp(deps: AppDependencies): Hono {
  return createAppComposition(deps).app;
}

export async function resolveWorkspaceMcpRouteDeps(
  routeDeps: ApiRouteDeps,
  grant: AccessGrant,
): Promise<ApiRouteDeps> {
  const catalogSourceSettings = routeDeps.catalogSourceSettings ?? routeDeps.settings;
  const resolvedCatalog = await resolveWorkspaceCatalogSettings(
    routeDeps.db,
    catalogSourceSettings,
    {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
    },
  );
  return { ...routeDeps, catalogSourceSettings, settings: resolvedCatalog.settings };
}

/**
 * Signed browser state must verify on every API replica; see
 * {@link resolveSignedStateSecret}. A per-process key is announced once so a
 * multi-replica operator knows why such round trips fail.
 */
function signedStateSecret(
  settings: AppDependencies["settings"],
  observability: Pick<ReturnType<typeof createObservability>, "warn">,
): string | readonly string[] {
  const resolved = resolveSignedStateSecret(settings);
  if (resolved.source === "process_random" && !["local", "test"].includes(settings.environment)) {
    observability.warn(
      "Signed browser state uses a per-process key; set OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET or OPENGENI_INTEGRATIONS_STATE_SECRET before running more than one API replica",
      { source: resolved.source },
    );
  }
  return resolved.previous ? [resolved.secret, resolved.previous] : resolved.secret;
}

/**
 * Voice pricing problems never fail boot (workers share this config); the
 * affected provider is withheld and the operator sees exactly why, once. A
 * provider that only inherited the turn model's deployment was never set up
 * for voice, so that is reported as unconfigured rather than as an error.
 */
export function reportVoiceInputPricingIssues(
  settings: AppDependencies["settings"],
  observability: Pick<ReturnType<typeof createObservability>, "error" | "info">,
): void {
  for (const issue of voiceInputPricingIssues(settings)) {
    const attributes = { providerId: issue.providerId, env: issue.env, reason: issue.reason };
    if (issue.inherited) {
      observability.info(
        `Voice input provider ${issue.providerId} is not configured: no voice deployment is set, and the turn model's deployment has no voice price`,
        attributes,
      );
      continue;
    }
    observability.error(
      `Voice input provider ${issue.providerId} is unavailable: ${issue.message}`,
      attributes,
    );
  }
}

function installCors(
  deps: AppDependencies,
  app: Hono,
  localBrowserBoundary: ReturnType<typeof createLocalBrowserBoundary>,
): void {
  const corsHeaders = {
    allowHeaders: [
      "Accept",
      "Authorization",
      "Content-Type",
      "Range",
      "X-OpenGeni-Access-Key",
      "X-OpenGeni-Api-Contract",
      "X-OpenGeni-Sdk-Version",
      "X-OpenGeni-Actor-Epoch",
      // Resumable voice-input chunk integrity/timing (cross-origin embeds).
      "X-OpenGeni-Chunk-Duration-Milliseconds",
      "X-OpenGeni-Chunk-Sha256",
      "X-OpenGeni-Chunk-Start-Milliseconds",
      "X-OpenGeni-Correlation-Id",
      // Set by the console inside a desktop app; only changes where a finished
      // browser sign-in returns.
      "X-OpenGeni-Desktop-App",
      "X-OpenGeni-Session-Csrf",
      // Session scope for a session proxy; the API itself ignores it.
      "X-OpenGeni-Session-Id",
      // Set by Site bridges on every bridged request (Site Data frame clamp).
      "X-OpenGeni-Site-Frame",
      "X-OpenGeni-Site-Frame-Id",
      "X-OpenGeni-Site-Id",
      "X-OpenGeni-Site-Version",
      "X-OpenGeni-Subject",
      "X-OpenGeni-User-Activity",
    ],
    exposeHeaders: [...OPENGENI_BROWSER_RESPONSE_HEADERS],
  };

  const publicApiCors = cors({
    ...corsHeaders,
    credentials: false,
    origin: "*",
  });

  const credentialedCors = cors({
    ...corsHeaders,
    credentials: true,
    origin: (origin) =>
      allowedCorsOrigin(deps.settings.corsAllowOriginRegex, origin) ? origin : null,
  });

  // The marketing site may read only the display identity, with cookies, and
  // only from its exact configured origins. This never widens the regex above.
  const landingOrigins = new Set(landingOriginEntries(deps.settings.landingOrigins));

  const displayIdentityCors = cors({
    allowHeaders: ["Accept"],
    allowMethods: ["GET"],
    credentials: true,
    origin: (origin) => origin,
  });

  const localCorsOriginAllowed = createLocalCorsOriginPolicy(deps.settings, localBrowserBoundary);

  const localCors = localCorsOriginAllowed
    ? cors({
        ...corsHeaders,
        credentials: true,
        origin: (origin, c) =>
          localCorsOriginAllowed(origin, localBrowserRequestHost(c.req.raw)) ? origin : null,
      })
    : null;

  app.use("*", (c, next) => {
    const origin = c.req.header("origin");
    if (localCors) {
      // Local mode never answers with wildcard CORS, in any environment: a
      // request without credentials acts as the local user, so any site could
      // otherwise read its responses. Origins outside the local policy get no
      // CORS grant (in local development the boundary above refused them).
      return origin ? localCors(c, next) : withVaryOrigin(c, next);
    }
    if (!origin) {
      // No Origin header means no cross-origin browser read: servers, CLIs,
      // same-origin GETs and no-cors subresources. They need no CORS grant, so
      // none is sent. The answer still varies by Origin, so a cache never
      // hands this grant-less response to a later cross-origin request.
      return withVaryOrigin(c, next);
    }
    if (landingOrigins.has(origin) && c.req.path === DISPLAY_IDENTITY_PATH) {
      return displayIdentityCors(c, next);
    }
    // Allowlisted console origins get credentialed CORS. Every other browser
    // origin gets the wildcard: customer pages call the public API directly
    // with a bearer API key, which needs no cookie. The wildcard never carries
    // credentials (browsers refuse `*` with credentials, and none is sent), so
    // a non-allowlisted origin can never read a cookie-authenticated answer.
    const middleware = allowedCorsOrigin(deps.settings.corsAllowOriginRegex, origin)
      ? credentialedCors
      : publicApiCors;
    if (middleware === credentialedCors) return middleware(c, next);
    // The wildcard answer differs from the grant-less no-Origin answer, so it
    // varies by Origin too: a shared cache must never hand one to the other
    // (the credentialed middleware adds Vary: Origin itself).
    return middleware(c, () => withVaryOrigin(c, next));
  });
}

function installRequestCompletionLog(
  deps: AppDependencies,
  app: Hono,
  observability: Observability,
  correlationIds: WeakMap<Context, string>,
  logHttpFailure: (c: Context, status: number, code: ErrorCode, error?: unknown) => void,
): void {
  app.use("*", async (c, next) => {
    const url = new URL(c.req.url);
    const route = routeLabel(url.pathname, registeredHandlerRoutePath(c));
    const correlationId = correlationIds.get(c) ?? crypto.randomUUID();
    const start = performance.now();
    const sdkVersion = observedSdkVersion(c.req.header("x-opengeni-sdk-version"));
    const span = observability.startSpan(
      `HTTP ${c.req.method} ${route}`,
      {
        "http.request.method": c.req.method,
        "opengeni.route": route,
        ...(sdkVersion ? { "opengeni.sdk.version": sdkVersion } : {}),
      },
      {
        ...requestSpanTraceParent(
          c.req.header("traceparent"),
          deps.settings.observabilityTrustIncomingTraceContext === true,
        ),
        kind: "server",
        childSpanLimit: HTTP_REQUEST_CHILD_SPAN_LIMIT,
      },
    );
    return await withMcpTelemetry(observability, span.traceId, () =>
      withTraceContext(span, async () => {
        try {
          await next();
          const status = c.res.status || 200;
          // Hono normally handles exceptions in onError before next() resolves.
          // Also cover a handler returning a 5xx without throwing.
          if (status >= 500) logHttpFailure(c, status, errorCodeForStatus(status), c.error);
          const durationSeconds = (performance.now() - start) / 1000;
          observability.recordHttpRequest({
            method: c.req.method,
            route,
            status,
            durationSeconds,
          });
          span.end({
            attributes: {
              "http.response.status_code": status,
              "opengeni.duration_ms": Math.round(durationSeconds * 1000),
            },
            ...(c.error ? { error: c.error } : {}),
          });
          const rejection =
            status >= 400
              ? httpRejectionFactsFromEnvelope(
                  await readRejectionEnvelope(c.res),
                  errorCodeForStatus(status),
                  {
                    status,
                    declared: declaredRejectionReason(c.req.raw),
                    thrown: c.error,
                  },
                )
              : null;
          const interactionFailure = observeInteractionRouteOutcome(observability, {
            context: c,
            method: c.req.method,
            route,
            status,
            durationMs: durationSeconds * 1000,
            rejectionReason: rejection?.reason,
            failureReason: status >= 400 ? interactionFailureReasonFromError(c.error) : null,
          });
          if (isOAuthCallbackRoute(route)) {
            observeOAuthCallback(observability, {
              route,
              status,
              location: c.res.headers.get("location"),
            });
          }
          if (rejection) {
            observability.recordHttpRejection({
              method: c.req.method,
              route,
              status,
              code: rejection.code,
              reason: rejection.reason,
            });
          }
          observability.info("HTTP request completed", {
            method: c.req.method,
            route,
            status,
            durationMs: Math.round(durationSeconds * 1000),
            traceId: span.traceId,
            spanId: span.spanId,
            correlationId,
            ...(sdkVersion ? { sdkVersion } : {}),
            ...interactionFailure,
            ...(rejection ? rejectionLogAttributes(rejection) : {}),
            ...(rejection ? rejectedTargetLogAttributes(url.pathname) : {}),
            ...(rejection
              ? await rejectedCallerLogAttributes(
                  c.req.raw.headers,
                  resolveFirstPartyDelegationVerificationSecrets(deps.settings),
                )
              : {}),
            ...(await delegatedRequestLogAttributes(
              c.req.raw.headers,
              resolveFirstPartyDelegationVerificationSecrets(deps.settings),
              { interactionFailed: !!interactionFailure },
            )),
          });
        } catch (error) {
          const status = httpStatusForError(error);
          const errorCode = errorCodeForStatus(status);
          const durationSeconds = (performance.now() - start) / 1000;
          observability.recordHttpRequest({
            method: c.req.method,
            route,
            status,
            durationSeconds,
          });
          const rejection = httpRejectionFactsFromError(error, errorCode, status);
          const interactionFailure = observeInteractionRouteOutcome(observability, {
            context: c,
            method: c.req.method,
            route,
            status,
            durationMs: durationSeconds * 1000,
            rejectionReason: rejection.reason,
            failureReason: interactionFailureReasonFromError(error),
          });
          observability.recordHttpRejection({
            method: c.req.method,
            route,
            status,
            code: rejection.code,
            reason: rejection.reason,
          });
          span.end({
            attributes: {
              "http.response.status_code": status,
              "opengeni.duration_ms": Math.round(durationSeconds * 1000),
            },
            error,
          });
          logHttpFailure(c, status, errorCode, error);
          // An exception escaping onError has no HTTP completion line.
          if (interactionFailure) {
            try {
              observability.info("Interaction request failed", {
                method: c.req.method,
                route,
                status,
                correlationId,
                ...interactionFailure,
                ...(await delegatedRequestLogAttributes(
                  c.req.raw.headers,
                  resolveFirstPartyDelegationVerificationSecrets(deps.settings),
                  { interactionFailed: true },
                )),
              });
            } catch {
              // Preserve the original failure.
            }
          }
          throw error;
        }
      }),
    );
  });
}

function installApiRequestGuards(
  deps: AppDependencies,
  app: Hono,
  observability: Observability,
  correlationIds: WeakMap<Context, string>,
): void {
  // Malformed JSON in a client request body is a 400 wherever a route reads it.
  app.use("/v1/*", async (c, next) => {
    tagRequestJsonParseErrors(c);
    await next();
  });

  // A request no registered handler answers is a 404 (or a 405 when the path
  // exists for other methods) before any authentication, authorization, or
  // contract middleware can turn it into a misleading 401/409/503. This runs
  // after the deployment perimeter so an unauthenticated caller of a
  // key-protected deployment learns nothing new.
  app.use("/v1/*", async (c, next) => {
    const unmatched = unmatchedRoute(app, c);
    if (!unmatched) {
      await next();
      return;
    }
    const requestId = correlationIds.get(c) ?? crypto.randomUUID();
    c.header(OPENGENI_API_CONTRACT_HEADER, OPENGENI_API_CONTRACT_REVISION);
    if (unmatched.status === 405) c.header("allow", unmatched.allow.join(", "));
    return c.json(
      ErrorEnvelope.parse({
        error: {
          status: unmatched.status,
          code: "not_found",
          message:
            unmatched.status === 405
              ? `Method ${c.req.method} is not supported for this resource. Allowed: ${unmatched.allow.join(", ")}.`
              : "Resource not found.",
          retryable: false,
          requestId,
        },
      }),
      unmatched.status,
    );
  });

  // A personal API key acts as its owner. Verify it and stamp this exact raw
  // Request before any route resolves access; the body limit above may have
  // rebuilt the Request, so this runs after it.
  app.use("/v1/*", async (c, next) => {
    await stampPersonalApiKeyRequest(c.req.raw, deps);
    await next();
  });

  // Subscription administration accepts the account administrators this
  // request authenticated as (configured key, account-scoped key, signed
  // delegation, organization admin). The database records the proof per
  // transaction; nothing is resolved unless a subscription writer asks.
  app.use("/v1/*", async (c, next) => {
    await withSubscriptionAccountAdministrators(
      (input) => resolveAccountAdminAuthorizationStamp(c, deps, input),
      next,
    );
  });

  app.use("/v1/*", async (c, next) => {
    c.header(OPENGENI_API_CONTRACT_HEADER, OPENGENI_API_CONTRACT_REVISION);
    if (
      deps.settings.environment !== "test" &&
      apiContractAdmission({
        method: c.req.method,
        pathname: new URL(c.req.url).pathname,
        authorization: c.req.header("authorization"),
        claimedRevision: c.req.header(OPENGENI_API_CONTRACT_HEADER),
      }) === "reject"
    ) {
      return c.json(
        {
          code: "API_CONTRACT_CHANGED",
          message: "The service was updated. Reload this client before changing state.",
          apiContractRevision: OPENGENI_API_CONTRACT_REVISION,
        },
        409,
      );
    }
    await next();
  });

  app.use("/v1/*", async (c, next) => {
    try {
      await next();
      try {
        await validateManagedAuthRequestActorLease(c.req.raw);
      } catch (error) {
        if (error instanceof ManagedAuthActorChangeError) {
          c.header("x-opengeni-actor-state", "changed");
          throw new HTTPException(409, { message: error.code, cause: error });
        }
        if (error instanceof ManagedAuthActorLeaseOutcomeUnknownError) {
          throw new ApiHttpError(503, {
            code: "upstream_unavailable",
            message: error.code,
            retryable: true,
            outcomeUnknown: true,
            details: { managedAuthCode: error.code },
          });
        }
        throw error;
      }
    } finally {
      await releaseManagedAuthRequestActorLease(c.req.raw).catch((error) => {
        observability.error("Managed actor mutation lease release failed", {
          error,
          errorClass: error instanceof Error ? error.name : "UnknownError",
        });
      });
    }
  });
}

function registerManagedAuthHandler(
  deps: AppDependencies,
  app: Hono,
  routeDeps: ApiRouteDeps,
  observability: Observability,
  managedAuth: ReturnType<typeof createManagedAuth>,
  managedAuthNewSignupsGate: ReturnType<typeof createManagedAuthNewSignupsGate>,
  managedAuthSessionAdapter: ApiRouteDeps["managedAuthSessionAdapter"],
): void {
  if (managedAuth) {
    app.on(["GET", "POST"], "/v1/auth/*", async (c) => {
      const pathname = new URL(c.req.url).pathname;
      const oauthCallbackProvider = managedAuthOAuthCallbackProvider(pathname);
      if (oauthCallbackProvider === "apple" && c.req.method === "POST") {
        if (!managedSocialClientId(deps.settings, "apple")) return c.notFound();
        return redirectAppleFormPost(managedAuth, c.req.raw);
      }
      let signupChallengeVerified = false;
      // The browser's Heedeo token for this attempt (docs/signup-abuse-protection.md,
      // "Heedeo shadow scoring"); only the user-create hook sends it.
      let heedeoSignupToken: string | null = null;
      const heedeoConfigured = heedeoKeysConfigured(deps.settings);
      if ((deps.settings.signupChallengeEnabled || heedeoConfigured) && oauthCallbackProvider) {
        const state = new URL(c.req.url).searchParams.get("state");
        const stored = state ? await findManagedAuthOAuthState(managedAuth, state) : null;
        if (stored && new Date(stored.expiresAt).getTime() > Date.now()) {
          signupChallengeVerified =
            deps.settings.signupChallengeEnabled &&
            oauthSignupChallengeVerified(stored.value, oauthCallbackProvider);
          if (heedeoConfigured) {
            heedeoSignupToken = heedeoTokenFromOAuthState(stored.value, oauthCallbackProvider);
          }
        }
      }
      const runSignup = <T>(operation: () => T): T =>
        runWithHeedeoSignup(heedeoSignupRequestFrom(c.req.raw, heedeoSignupToken), () =>
          runWithSignupChallenge(signupChallengeVerified, operation),
        );
      if (
        pathname === "/v1/auth/sign-up/email" &&
        c.req.method === "POST" &&
        !(await managedAuthNewSignupsGate.signupsOpen())
      ) {
        // Launch-load safety switch: refuse before Better Auth hashes the
        // password or sends mail. Better Auth's own disableSignUp flags and
        // the user-create hook remain the backstop for every other path.
        return managedAuthNewSignupsPausedResponse();
      }
      if (
        deps.settings.signupChallengeEnabled &&
        pathname === "/v1/auth/sign-up/email" &&
        c.req.method === "POST"
      ) {
        const input = await c.req.raw
          .clone()
          .json()
          .catch(() => null);
        await verifySignupChallenge(deps.settings, input?.signupChallengeToken);
        signupChallengeVerified = true;
      }
      if (heedeoConfigured && pathname === "/v1/auth/sign-up/email" && c.req.method === "POST") {
        const input = await c.req.raw
          .clone()
          .json()
          .catch(() => null);
        heedeoSignupToken = heedeoToken(input?.heedeoToken);
      }
      if (
        emailSignInChallengeRequired(deps.settings) &&
        pathname === "/v1/auth/sign-in/email" &&
        c.req.method === "POST"
      ) {
        // Credential stuffing guesses passwords here; the sign-in form sends
        // the same challenge token as sign-up. A sign-in creates no account,
        // so it never grants the sign-up proof.
        const input = await c.req.raw
          .clone()
          .json()
          .catch(() => null);
        await verifyEmailSignInChallenge(deps.settings, input?.signupChallengeToken);
      }
      let signupProviderRequest =
        oauthCallbackProvider === "apple"
          ? await appleCallbackProviderRequest(managedAuth, c.req.raw)
          : c.req.raw;
      if (pathname === "/v1/auth/sign-in/social" && c.req.method === "POST") {
        const body = await c.req.raw
          .clone()
          .json()
          .catch(() => null);
        if (
          !body ||
          !ManagedSignInProvider.safeParse(body.provider).success ||
          Object.prototype.hasOwnProperty.call(body, "idToken")
        ) {
          return c.json(
            {
              code: "SIGN_IN_METHOD_OAUTH_REDIRECT_REQUIRED",
              message: "Use the browser OAuth sign-in redirect",
            },
            403,
          );
        }
      }
      if (pathname === "/v1/auth/sign-in/social" && c.req.method === "POST") {
        const body = await c.req.raw.clone().json();
        const verified = await verifySocialSignupChallenge(
          deps.settings,
          body.signupChallengeToken,
          {
            onUnverified: (managedAuthCode) =>
              observability.warn("Social sign-in started without signup challenge proof", {
                managedAuthCode,
                provider: body.provider,
              }),
          },
        );
        body.additionalData = {
          ...body.additionalData,
          opengeniSignupChallenge: verified
            ? { provider: body.provider, expiresAt: Date.now() + 600_000 }
            : null,
          // Server-owned: a browser-sent value is always replaced.
          opengeniHeedeo: heedeoConfigured
            ? (heedeoOAuthState(body.provider, body.heedeoToken) ?? null)
            : null,
        };
        delete body.signupChallengeToken;
        delete body.heedeoToken;
        signupProviderRequest = new Request(c.req.raw, { body: JSON.stringify(body) });
      }
      if (oauthCallbackProvider) {
        const connectResponse = await handleManagedSignInConnectCallback(
          c,
          routeDeps,
          oauthCallbackProvider,
          signupProviderRequest,
        );
        if (connectResponse) return connectResponse;
      }
      if (
        new Set([
          "link-social",
          "unlink-account",
          "list-accounts",
          "set-password",
          "change-password",
          "change-email",
          "update-user",
          "delete-user",
          "get-access-token",
          "refresh-token",
          "account-info",
        ]).has(pathname.slice("/v1/auth/".length))
      ) {
        return c.json(
          {
            code: "SIGN_IN_METHOD_PRODUCT_ROUTE_REQUIRED",
            message: "Use personal sign-in method settings",
          },
          403,
        );
      }
      if (deps.settings.managedAuthSessionSetMode === "legacy") {
        return oauthCallbackProvider
          ? await runManagedAuthProvider(
              oauthCallbackProvider,
              async () => await runSignup(() => managedAuth.handler(signupProviderRequest)),
            )
          : await runSignup(() => managedAuth.handler(signupProviderRequest));
      }
      requireManagedAuthProviderRouteAllowed(c.req.method, pathname);
      // Provider authentication/recovery is isolated from whichever actor the
      // browser currently renders. Selected-session capabilities are all
      // product-owned above this wildcard and generation/epoch fenced.
      const authority = getCookie(c, MANAGED_AUTH_SESSION_SET_COOKIE);
      let providerResponse: Response;
      let preserveCookieNames: readonly string[] | undefined;
      if (oauthCallbackProvider) {
        const attempt = await resolveManagedAuthOAuthAttempt(
          managedAuth,
          c.req.raw,
          oauthCallbackProvider,
          managedAuthPublicOrigins(deps.settings),
        );
        if (!attempt || !authority || attempt.authorityHash !== managedAuthSha256(authority)) {
          throw new HTTPException(409, { message: "provider_route_blocked" });
        }
        const isolated = await isolatedManagedAuthOAuthCallbackRequest(
          managedAuth,
          signupProviderRequest,
        );
        preserveCookieNames = [isolated.stateCookieName];
        const handled = await runManagedAuthAttempt(
          attempt.transactionId,
          oauthCallbackProvider,
          async () => {
            const response = await runSignup(() => managedAuth.handler(isolated.request));
            return {
              response,
              authSessionId: currentManagedAuthCreatedSessionId(),
            };
          },
        );
        providerResponse = handled.response;
        if (
          !handled.authSessionId &&
          managedAuthOAuthReturnMatches(
            providerResponse.headers.get("location") ?? "",
            attempt.returnOrigin,
            attempt.transactionId,
            "complete",
          )
        ) {
          const location = new URL("/account-auth", attempt.returnOrigin);
          location.searchParams.set("transaction", attempt.transactionId);
          location.searchParams.set("social", "error");
          providerResponse = Response.redirect(location, 302);
        } else if (handled.authSessionId) {
          try {
            await adoptManagedAuthSession({
              db: deps.db,
              adapter: managedAuthSessionAdapter!,
              authority,
              authorityHash: attempt.authorityHash,
              csrfHash: managedAuthCsrfHash(authority),
              operationId: managedAuthDerivedUuid(
                "opengeni:managed-auth:social-completion",
                `${attempt.transactionId}:${attempt.provider}`,
              ),
              requestDigest: managedAuthSecretRequestDigest(deps.settings.betterAuthSecret!, {
                operation: "social_completion",
                transactionId: attempt.transactionId,
                provider: attempt.provider,
                expectedGeneration: attempt.expectedGeneration,
                expectedActorEpoch: attempt.expectedActorEpoch,
              }),
              expectedGeneration: attempt.expectedGeneration,
              expectedActorEpoch: attempt.expectedActorEpoch,
              transactionId: attempt.transactionId,
              transactionSecretHash: attempt.transactionSecretHash,
              authSessionId: handled.authSessionId,
              mode: deps.settings.managedAuthSessionSetMode,
            });
          } catch {
            // adoptManagedAuthSession revokes only when durable reconciliation
            // proves that completion did not commit. An uncertain outcome may
            // already point the selected slot at this session, so the callback
            // must not independently revoke it.
            const location = new URL("/account-auth", attempt.returnOrigin);
            location.searchParams.set("transaction", attempt.transactionId);
            location.searchParams.set("social", "error");
            providerResponse = Response.redirect(location, 302);
          }
        }
      } else {
        const headers = new Headers(c.req.raw.headers);
        headers.delete("cookie");
        headers.delete("authorization");
        headers.delete("x-forwarded-user");
        const providerRequest = new Request(c.req.raw, { headers });
        const discardProviderSession =
          deps.settings.managedAuthSessionSetMode === "broker" || authority !== undefined;
        providerResponse = discardProviderSession
          ? await runManagedAuthDiscardedProviderSession(
              async () => await runSignup(() => managedAuth.handler(providerRequest)),
            )
          : await runSignup(() => managedAuth.handler(providerRequest));
      }
      let replacementCookies: readonly string[] | undefined;
      if (deps.settings.managedAuthSessionSetMode === "broker") {
        replacementCookies = await managedAuthSessionAdapter!.createLegacySelectedSessionCookies(
          null,
          c.req.header("cookie") ?? null,
        );
      } else {
        if (authority !== undefined) {
          const snapshot = await getManagedAuthSessionSetSnapshot(deps.db, {
            authorityHash: managedAuthSha256(authority),
            mode: "dual",
            includeInternal: true,
            readOnly: true,
          });
          if (snapshot) {
            replacementCookies =
              await managedAuthSessionAdapter!.createLegacySelectedSessionCookies(
                snapshot.selected,
                c.req.header("cookie") ?? null,
              );
          } else {
            replacementCookies =
              await managedAuthSessionAdapter!.createLegacySelectedSessionCookies(
                null,
                c.req.header("cookie") ?? null,
              );
          }
        }
      }
      return await scrubManagedAuthProviderResponse(providerResponse, {
        replacementCookies,
        preserveCookieNames,
      });
    });
  }
}

function registerClientConfigRoute(
  deps: AppDependencies,
  app: Hono,
  routeDeps: ApiRouteDeps,
  observability: Observability,
  managedAuthNewSignupsGate: ReturnType<typeof createManagedAuthNewSignupsGate>,
  transcription: ApiRouteDeps["transcription"],
  firstAccountSetupGate: ReturnType<typeof createDatabaseFirstAccountSetupGate>,
  transcriptionSegmenter: ApiRouteDeps["transcriptionSegmenter"],
  objectStorage: ApiRouteDeps["objectStorage"],
  configuredEmbedder: () => DocumentServices["embedder"] | null,
): void {
  app.get("/v1/config/client", async (c) => {
    c.header("cache-control", "no-store");
    const resolvedCatalog = await resolveCatalogSettings(deps.db, deps.settings);
    let catalogSettings = resolvedCatalog.settings;
    let selections = resolveWorkspaceModelSelection({
      settings: catalogSettings,
      policy: null,
      codexSubscriptionActive: false,
    });
    let defaultSelection = selectDefaultSessionModel({
      settings: catalogSettings,
      selections,
      workspaceDefaults: null,
      creditsAvailable: false,
    });
    let modelSelectionForbidden = false;
    // EU-only inference for the caller's workspace (none without one).
    let requiredModelGeography: "eu" | undefined;
    let voiceInputAvailable = false;
    let voiceInputProviders: string[] = [];
    let voiceInputModels: DictationModelOption[] = [];
    // Console agents are on for the caller's organization (its workspace's, or
    // an organization key's own).
    let orgAgentsEnabled = false;
    const requestedWorkspaceId = c.req.query("workspaceId");
    if (
      requestedWorkspaceId !== undefined &&
      !z.string().uuid().safeParse(requestedWorkspaceId).success
    ) {
      throw new HTTPException(422, { message: "workspaceId must be a UUID" });
    }
    const callerScoped =
      requestedWorkspaceId !== undefined ||
      deps.settings.productAccessMode !== "managed" ||
      c.req.header("authorization") !== undefined ||
      // Browser bootstrap precedes session-set reconciliation. A cookie alone
      // cannot scope this public read (broker/changed actors need an epoch).
      c.req.header("x-opengeni-actor-epoch") !== undefined ||
      c.req.header("x-opengeni-external-actor") !== undefined;
    if (callerScoped) {
      let context: Awaited<ReturnType<typeof requireAccessContext>> | null = null;
      try {
        context = await requireAccessContext(c, routeDeps);
      } catch (error) {
        // A stale browser cookie must not break the signed-out bootstrap.
        // Explicit workspace/bearer/external-actor requests fail closed.
        if (
          !(error instanceof HTTPException && error.status === 401) ||
          requestedWorkspaceId !== undefined ||
          c.req.header("authorization") !== undefined ||
          c.req.header("x-opengeni-actor-epoch") !== undefined ||
          c.req.header("x-opengeni-external-actor") !== undefined
        ) {
          throw error;
        }
      }
      const workspaceId = requestedWorkspaceId ?? context?.defaultWorkspaceId;
      if (context && workspaceId) {
        const grant = await requireAccessGrant(c, routeDeps, workspaceId);
        orgAgentsEnabled = orgAgentsEnabledForAccount(deps.settings, grant.accountId);
        await withAccessGrantSessionRlsContext(routeDeps, grant, async () => {
          // Catalog overlay and picker project the same live metadata, not two
          // separately loaded copies. Subscription/provider liveness stays fresh.
          const catalogInputs = await loadWorkspaceModelCatalogInputs(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            providerKinds: [
              "vercel_gateway",
              "openrouter",
              "opper",
              ...CLAUDE_CONNECTION_KINDS.filter(
                (kind) => kind !== "claude_subscription" || deps.settings.claudeSubscriptionEnabled,
              ),
            ],
            organizationProviderKinds: [
              "vercel_gateway",
              "openrouter",
              "opper",
              "openai",
              "azure_openai",
              ...CLAUDE_CONNECTION_KINDS,
            ],
          });
          catalogSettings = (
            await resolveWorkspaceCatalogSettings(deps.db, deps.settings, {
              accountId: grant.accountId,
              workspaceId,
              catalogInputs,
              deploymentCatalog: resolvedCatalog,
            })
          ).settings;
          selections = await resolveCallerWorkspaceModelSelections(
            deps.db,
            catalogSettings,
            { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
            { observeAvailability: true, catalogInputs },
          );
          const billingOrigin = await billingOriginForAccessGrant(routeDeps, grant);
          if (connectedSubscriptionsRefusedForOrigin(deps.settings, billingOrigin)) {
            selections = selections.filter(
              ({ model }) => ownModelFunding(model) !== "subscription",
            );
          }
          if (!hasPermission(grant.permissions, "sessions:create")) {
            modelSelectionForbidden = true;
            selections = [];
          }
          requiredModelGeography = (
            await settingsWithInferenceResidency(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              settings: catalogSettings,
            })
          ).requiredModelGeography;
          const workspaceSettings = await getWorkspaceSettings(deps.db, workspaceId);
          const voicePreferences = WorkspaceVoiceInputSettings.safeParse(
            workspaceSettings?.voiceInput,
          ).data;
          const voiceContext = {
            accountId: grant.accountId,
            workspaceId,
            subjectId: grant.subjectId,
            preferredProvider: voicePreferences?.preferredProvider,
            fallbackEnabled: voicePreferences?.fallbackEnabled,
          };
          if (hasPermission(grant.permissions, "sessions:create") && transcription) {
            // `providers` lists every ready provider (the workspace picker);
            // `available` honours the workspace preference and fallback, so
            // the composer never offers a mic every request would refuse.
            if (transcription.availability) {
              const voice = await transcription.availability(voiceContext);
              voiceInputProviders = voice.providers;
              voiceInputModels = voice.models;
              voiceInputAvailable = voice.providers.length > 0 && voice.available;
            } else {
              voiceInputProviders =
                (await transcription.availableProviderIds?.(voiceContext)) ?? [];
              voiceInputModels = (await transcription.availableModels?.(voiceContext)) ?? [];
              voiceInputAvailable =
                voiceInputProviders.length > 0 &&
                (await Promise.resolve(transcription.available(voiceContext)).catch(() => false));
            }
          }

          defaultSelection = await resolveDefaultSessionModelForSelections(deps.db, {
            settings: catalogSettings,
            accountId: grant.accountId,
            workspaceSettings: workspaceSettings ?? {},
            selections,
            billingOrigin,
          });
        });
      } else if (context) {
        // An organization key has no implicit workspace. Do not advertise
        // another workspace's authority; it can request an exact workspace.
        selections = [];
        modelSelectionForbidden = true;
        orgAgentsEnabled = orgAgentsEnabledForAccount(deps.settings, context.defaultAccountId);
      }
    }
    const residencySettings = { ...deps.settings, requiredModelGeography };
    const models = selections.filter(isWorkspaceModelAdmissible);
    const defaultModel = defaultSelection.model;
    const fallbackDefinition = selections.find(
      ({ model }) => model.id === defaultModel || model.aliases.includes(defaultModel),
    );
    const legacyModelFallback =
      models.length === 0
        ? {
            id: defaultModel,
            availability: {
              status: "unavailable" as const,
              selectable: false as const,
              reason: modelSelectionForbidden
                ? ("policy_blocked" as const)
                : (fallbackDefinition?.availability.reason ?? ("unsupported" as const)),
              checkedAt: fallbackDefinition?.availability.checkedAt ?? null,
            },
          }
        : undefined;
    return c.json(
      ClientConfig.parse({
        deploymentRevision: deps.settings.deploymentRevision,
        claudeSubscriptionEnabled: deps.settings.claudeSubscriptionEnabled,
        ...(deps.settings.antigravitySubscriptionEnabled &&
        deps.settings.productAccessMode === "managed"
          ? { antigravitySubscriptionEnabled: true }
          : {}),
        ...(deps.settings.claudeCodeApiKeyEnabled ? { claudeCodeApiKeyEnabled: true } : {}),
        ...(azureOpenAIDeploymentIdentityAvailable(deps.settings)
          ? { azureOpenAIDeploymentIdentity: true }
          : {}),
        connectedMachines: deps.settings.sandboxSelfhostedEnabled,
        publicSkillSources: deps.settings.publicSkillSourcesEnabled,
        remoteImageFetch: deps.settings.remoteImageFetchEnabled,
        ...(orgAgentsEnabled ? { orgAgents: true } : {}),
        artifactExport: deps.settings.artifactMaterializerDeployed,
        mcpRegistryDiscovery: deps.settings.mcpRegistryDiscoveryEnabled,
        // The /desktop routes answer 404 when the release lookup is off and no
        // version is pinned, so the console must not link to them then.
        desktopDownloads:
          deps.settings.desktopReleaseLookupEnabled || Boolean(deps.settings.desktopStableVersion),
        browserExtension: browserExtension(deps.settings),
        apiContractRevision: OPENGENI_API_CONTRACT_REVISION,
        ...(deps.settings.serverVersion ? { serverVersion: deps.settings.serverVersion } : {}),
        defaultModel,
        allowedModels: models.length > 0 ? models.map(({ model }) => model.id) : [defaultModel],
        ...(legacyModelFallback ? { legacyModelFallback } : {}),
        // Availability remains an observation hint, not the admission predicate.
        models: withRegionAvailability(models, requiredModelGeography).map(
          ({ model, availability }) => ({
            ...projectClientModel(model),
            availability,
          }),
        ),
        defaultReasoningEffort: defaultSelection.reasoningEffort,
        allowedReasoningEfforts: configuredAllowedReasoningEfforts(deps.settings),
        defaultSandboxBackend: deps.settings.sandboxBackend,
        mcpServers: deps.settings.mcpServers.map((server) => ({
          id: server.id,
          name: server.name ?? server.id,
        })),
        firstPartyMcpTools: selectableFirstPartyMcpToolPolicy(deps.settings),
        codeSearch: codeSearchDeploymentPolicy(residencySettings),
        // Archiving needs object storage; without it the worker never archives.
        ...(deps.settings.sessionArchiveEnabled && objectStorage
          ? {
              sessionArchive: {
                enabled: true as const,
                idleDays: deps.settings.sessionArchiveIdleDays,
              },
            }
          : {}),
        agentConfig: clientAgentConfig(residencySettings),
        // Region availability of every model-backed side feature for the
        // caller's workspace: `region_restricted` shows "Not supported in EU".
        // Knowledge reads the deployment's embedder (only resolved under EU).
        inferenceFeatures: inferenceFeatureAvailability(
          residencySettings,
          requiredModelGeography === "eu" ? { embedder: configuredEmbedder() } : {},
        ),
        // Producer capability for per-task usage limits. Clients only offer a
        // new limit when enabled; existing limits stay visible and removable.
        sessionUsageLimits: {
          enabled: sessionUsageLimitsProducerEnabled(deps.settings),
        },
        eventTriggers: { enabled: eventTriggersEnabled(deps.settings) },
        // Clients offer "Runs as: The workspace" only on servers that accept it.
        scheduledTaskRunAsWorkspace: true,
        fileUploads: {
          enabled: objectStorage !== null,
          // Clients send larger files in parts (CreateFileUploadRequest.multipart).
          maxSizeBytes: objectStorage ? objectStorageMaxObjectBytes(objectStorage) : 5_000_000_000,
        },
        voiceInput: {
          providers: voiceInputProviders,
          ...(voiceInputModels.length > 0 ? { models: voiceInputModels } : {}),
          available: voiceInputAvailable,
          maxDurationSeconds: deps.settings.voiceInputMaxDurationSeconds,
          maxSizeBytes: deps.settings.voiceInputMaxSizeBytes,
          acceptedMimeTypes: [...VOICE_INPUT_ACCEPTED_MIME_TYPES],
          ...(objectStorage &&
          transcription &&
          transcriptionSegmenter &&
          voiceInputAvailable &&
          (await transcriptionSegmenter.available())
            ? {
                resumable: {
                  maxDurationSeconds: deps.settings.voiceInputResumableMaxDurationSeconds,
                  maxSizeBytes: deps.settings.voiceInputResumableMaxSizeBytes,
                  maxChunkSizeBytes: deps.settings.voiceInputResumableMaxChunkSizeBytes,
                  providerSegmentSeconds: Math.min(
                    TRANSCRIPTION_PROVIDER_SEGMENT_SECONDS,
                    deps.settings.voiceInputMaxDurationSeconds,
                  ),
                },
              }
            : {}),
        },
        productAccessMode: deps.settings.productAccessMode,
        billingMode: deps.settings.billingMode,
        managedAuthSessionSetMode: deps.settings.managedAuthSessionSetMode,
        auth: clientAuthConfig(
          deps.settings,
          deps.settings.productAccessMode === "managed"
            ? await managedAuthNewSignupsGate.signupsOpen()
            : true,
          deps.settings.productAccessMode === "managed" && heedeoKeysConfigured(deps.settings)
            ? heedeoClientConfig(deps.settings, await readHeedeoSignupMode(deps.db))
            : undefined,
          deps.settings.productAccessMode === "managed" &&
            // The server still enforces the code at sign-up if this read fails.
            (await firstAccountSetupGate.required().catch((error: unknown) => {
              observability.warn("Could not check whether the first account exists", {
                error: error instanceof Error ? error.message : String(error),
              });
              return false;
            })),
        ),
        documentationUrl: deps.settings.documentationUrl,
        analytics: clientAnalyticsConfig(deps.settings),
        legal: clientLegalConfig(deps.settings),
        ...(deps.settings.supportEmail ? { supportEmail: deps.settings.supportEmail } : {}),
        // Channel-A structured services (P4.4) ride exec/readFile/createEditor,
        // available on every real backend; `none` has no box so they are all off.
        // Per-session availability is still negotiated on /stream-capabilities.
        structuredServices: structuredServicesHint(deps.settings.sandboxBackend),
        sites: clientSitesConfig(deps.settings),
      }),
    );
  });
}

function registerOrganizationMcpRoute(
  deps: AppDependencies,
  app: Hono,
  routeDeps: ApiRouteDeps,
  observability: Observability,
): void {
  // Per connection: calls in general, and new delegated chats. Counted in
  // Postgres so every API process shares one budget per connection.
  const sharedMcpLimiter = (budget: string, capacity: number, refillPerSecond: number) =>
    createSharedConnectionRateLimiter({
      capacity,
      refillPerSecond,
      admitShared: (input) => admitMcpConnectionRateLimit(routeDeps.db, { ...input, budget }),
      onFallback: (error) =>
        observability.warn("MCP rate limit fell back to this process", {
          budget,
          error: error instanceof Error ? error.message : String(error),
        }),
    });

  const organizationMcpCallLimiter = sharedMcpLimiter("call", 120, 2);

  const organizationMcpDelegateLimiter = sharedMcpLimiter("delegate", 20, 1 / 30);

  // skills_sync from a repository reads public GitHub, like a Skill import.
  const skillRepositoryReader = createGitHubSkillSourceClient(routeDeps.settings);

  // The organization MCP server: every public action, as a person who signed
  // in (capped by their connection's access setting) or as an organization
  // API key. Each action runs the real route in this process.
  app.all(ORGANIZATION_MCP_PATH, async (c) => {
    let boundedRequest: Request;
    try {
      boundedRequest = await boundedMcpRequest(c.req.raw);
    } catch (error) {
      if (error instanceof McpPayloadTooLargeError) {
        throw new HTTPException(413, { message: "MCP request body exceeds the safety limit" });
      }
      throw error;
    }
    const challenge = () => {
      if (deps.settings.mcpOauthEnabled) {
        c.header("www-authenticate", mcpOAuthAuthenticateHeader(routeDeps, ORGANIZATION_MCP_PATH));
      }
    };
    let caller: OrganizationMcpCaller;
    let auditProvenance: ActionAuditProvenance | undefined;
    let organizationKeyAccountId: string | null = null;
    let connectionSettings:
      | {
          id: string;
          accountId: string;
          subjectId: string;
          settings: OrganizationMcpConnectionSettings;
        }
      | undefined;
    // Who the per-connection rate limit counts: the connection, the person's
    // key, or the organization key.
    let rateKey: string;
    try {
      const connection = await resolveOrganizationMcpOAuthAccess(routeDeps, c.req.raw);
      const personalKey = connection
        ? null
        : verifiedDelegatedHumanAuthorizationForRequest(c.req.raw);
      if (connection) {
        caller = {
          kind: "person",
          accountId: connection.accountId,
          subjectId: connection.subjectId,
          access: connection.organizationAccess,
        };
        // A connected agent (signed in with the person's Opengeni login).
        auditProvenance = {
          source: "agent",
          principalKind: "organization_mcp_connection",
          via: "organization_mcp",
          organizationMcpConnectionId: connection.refreshFamilyId,
        };
        connectionSettings = {
          id: connection.refreshFamilyId,
          accountId: connection.accountId,
          subjectId: connection.subjectId,
          settings: await getOrganizationMcpConnectionSettings(routeDeps.db, {
            accountId: connection.accountId,
            connectionId: connection.refreshFamilyId,
            subjectId: connection.subjectId,
          }),
        };
        rateKey = `connection:${connection.refreshFamilyId}`;
      } else if (personalKey) {
        // A personal API key: the person who created it, with its access.
        // Each action rechecks their live access, exactly as for sign-in.
        await requireAccessContext(c, routeDeps);
        caller = {
          kind: "person",
          accountId: personalKey.organizationId,
          subjectId: personalKey.subjectId,
          access: normalizeOrganizationAccessPolicy({
            preset: "custom",
            permissions: [...personalKey.permissions],
            workspaceScope: personalKey.workspaceScope,
          }),
        };
        auditProvenance = {
          source: "api",
          principalKind: "personal_api_key",
          via: "organization_mcp",
        };
        rateKey = `person:${personalKey.organizationId}:${personalKey.subjectId}`;
      } else {
        const context = await requireAccessContext(c, routeDeps);
        const authorization = c.req.header("authorization");
        organizationKeyAccountId =
          accountScopedApiKeyWorkspaceAuthority(context)?.accountId ?? null;
        if (!organizationKeyAccountId || !authorization) {
          throw new HTTPException(403, {
            message:
              "Connect with Opengeni sign-in, a personal API key or an organization API key.",
          });
        }
        caller = {
          kind: "key",
          authorization,
          accessKey: c.req.header("x-opengeni-access-key") ?? null,
        };
        rateKey = `key:${organizationKeyAccountId}:${context.subjectId}`;
      }
    } catch (error) {
      if (error instanceof HTTPException && error.status === 401) challenge();
      throw error;
    }
    // The organization whose account context holds the shared bucket.
    const rateAccountId = caller.kind === "person" ? caller.accountId : organizationKeyAccountId!;
    // This reaches every workspace of the organization: EU-only content stays
    // in EU-only workspaces when another Opengeni workspace calls.
    await requireCallingWorkspaceContentExchange(routeDeps.db, c.req.raw, {
      accountId: caller.kind === "person" ? caller.accountId : organizationKeyAccountId!,
    });
    // Stateless JSON-response transport: there is no server-to-client stream.
    // Answering GET with an empty 200 made clients (Claude) reconnect every
    // second; refuse it after authorization, as the workspace endpoint does.
    if (c.req.method === "GET") {
      const version = c.req.header("mcp-protocol-version");
      if (version && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
        return c.json(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32000, message: "Unsupported protocol version." },
          },
          400,
        );
      }
      return c.json(
        { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed." } },
        405,
        { allow: "POST" },
      );
    }
    const transport = createApiMcpTransport({ enableJsonResponse: true });
    const mcp = buildOrganizationMcpServer({
      caller,
      ...(auditProvenance ? { auditProvenance } : {}),
      origin: new URL(c.req.url).origin,
      publicOrigin: canonicalPublicOrigin(deps.settings.publicBaseUrl),
      // Sign-in, personal and organization keys over MCP are API use.
      // A coding agent on someone's computer (a connection or a personal key)
      // reads app data as a viewer unless its connection may manage it, and
      // reaches only members-only apps.
      ...(caller.kind === "person"
        ? {
            outsideAgent: {
              appData: connectionSettings?.settings.appDataAccess ?? "viewer",
              // Its writes are recorded as this connected agent, not as the person.
              ...(connectionSettings ? { connectionId: connectionSettings.id } : {}),
            },
          }
        : {}),
      ...(connectionSettings
        ? {
            connection: {
              id: connectionSettings.id,
              settings: connectionSettings.settings,
              setDefaultWorkspace: async (workspaceId: string) => {
                await updateOrganizationMcpConnectionSettings(routeDeps.db, {
                  accountId: connectionSettings!.accountId,
                  connectionId: connectionSettings!.id,
                  subjectId: connectionSettings!.subjectId,
                  defaultWorkspaceId: workspaceId,
                });
              },
            },
          }
        : {}),
      readSkillRepository: async (url) => await readSkillRepository(url, skillRepositoryReader),
      admit: async (toolName) => {
        const bucket = { accountId: rateAccountId, key: rateKey };
        const call = await organizationMcpCallLimiter.admit(bucket);
        if (call > 0 || toolName !== "delegate") return call;
        return await organizationMcpDelegateLimiter.admit(bucket);
      },
      dispatch: async (request) => {
        stampRequestBillingOrigin(
          request,
          fundedBillingOrigin(
            caller.kind === "person" ? caller.accountId : organizationKeyAccountId,
            "api",
          ),
        );
        return await app.fetch(request, c.env);
      },
      signal: c.req.raw.signal,
    });
    try {
      await mcp.connect(transport);
      return await handleMcpRequestWithClientAbort(transport, boundedRequest, c.req.raw.signal);
    } finally {
      await mcp.close().catch(() => undefined);
    }
  });
}

function registerWorkspaceMcpRoute(
  deps: AppDependencies,
  app: Hono,
  routeDeps: ApiRouteDeps,
): void {
  app.use(
    "/v1/workspaces/:workspaceId/*",
    nativeWorkspaceMiddleware(async (c, next) => {
      const workspaceId = c.req.param("workspaceId")!;
      if (workspaceRequestRequiresCodexAccountPrevalidation(c.req.raw)) {
        const grant = await requireAccessGrant(c, routeDeps, workspaceId);
        await validateCodexAccountTarget(c.req.raw);
        await withAccessGrantSessionRlsContext(routeDeps, grant, next);
        return;
      }
      if (workspaceActorContextExempt(c.req.method, new URL(c.req.url).pathname, c.req.path)) {
        await next();
        return;
      }
      // Match Hono's decoded routing path before first-use membership and RLS.
      const permission =
        c.req.method === "PUT" &&
        /^\/v1\/workspaces\/[^/]+\/artifact-catalog\/[^/]+\/[^/]+\/pin$/.test(c.req.path)
          ? "artifacts:publish"
          : undefined;
      const grant = await requireAccessGrant(c, routeDeps, workspaceId, permission);
      await withAccessGrantSessionRlsContext(routeDeps, grant, next);
    }),
  );

  // Requests a host forwarded from a Site frame: SITE_OPERATIONS only, only
  // the frame's own sessions, and the validated Site origin as provenance.
  app.use("/v1/workspaces/:workspaceId/*", nativeWorkspaceMiddleware(siteFrameGuard(routeDeps)));

  app.all("/v1/workspaces/:workspaceId/mcp", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    // This endpoint uses a fresh stateless JSON-response transport per POST;
    // there is no persistent server-to-client stream. Refuse GET only after
    // the existing OAuth/workspace/session authorization, before tool setup.
    const unsupportedGet = () => {
      const version = c.req.header("mcp-protocol-version");
      if (version && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
        return c.json(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32000, message: "Unsupported protocol version." },
          },
          400,
        );
      }
      return c.json(
        { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed." } },
        405,
        { allow: "POST" },
      );
    };
    let boundedRequest: Request;
    try {
      boundedRequest = await boundedMcpRequest(c.req.raw);
    } catch (error) {
      if (error instanceof McpPayloadTooLargeError) {
        throw new HTTPException(413, {
          message: "MCP request body exceeds the safety limit",
        });
      }
      throw error;
    }
    let oauthAccess: Awaited<ReturnType<typeof resolveMcpOAuthRouteAccess>>;
    try {
      oauthAccess = await resolveMcpOAuthRouteAccess(routeDeps, c.req.raw, workspaceId);
    } catch (error) {
      if (error instanceof HTTPException && error.status === 401) {
        c.header(
          "www-authenticate",
          mcpOAuthAuthenticateHeader(routeDeps, new URL(c.req.url).pathname),
        );
      }
      throw error;
    }
    if (oauthAccess) {
      return await withAccessGrantSessionRlsContext(routeDeps, oauthAccess.grant, async () => {
        if (c.req.method === "GET") return unsupportedGet();
        const prepared = await prepareWorkspaceToolGatewayForMcpRequest(boundedRequest, (options) =>
          prepareMcpOAuthWorkspaceToolGateway(
            routeDeps,
            oauthAccess.grant,
            oauthAccess.allowedToolIdentities,
            options,
          ),
        );
        const transport = createApiMcpTransport({
          enableJsonResponse: true,
        });
        const mcp = buildWorkspaceToolGatewayMcpServer(
          prepared,
          oauthAccess.grant,
          routeDeps.observability,
        );
        try {
          await mcp.connect(transport);
          return await handleMcpRequestWithClientAbort(transport, boundedRequest, c.req.raw.signal);
        } finally {
          await Promise.allSettled([mcp.close(), prepared.close()]);
        }
      });
    }
    let authorization: Awaited<ReturnType<typeof requireMcpAccessGrantAuthorization>>;
    try {
      authorization = await requireMcpAccessGrantAuthorization(c, routeDeps, workspaceId);
    } catch (error) {
      if (deps.settings.mcpOauthEnabled && error instanceof HTTPException && error.status === 401) {
        c.header(
          "www-authenticate",
          mcpOAuthAuthenticateHeader(routeDeps, new URL(c.req.url).pathname),
        );
      }
      throw error;
    }
    const grant = authorization.grant;
    // Another Opengeni workspace calling: EU-only content stays in EU-only
    // workspaces.
    await requireCallingWorkspaceContentExchange(routeDeps.db, c.req.raw, {
      workspaceId: grant.workspaceId,
    });
    // MCP handshakes (initialize, ping, notifications) read and disclose
    // nothing scoped. A session-bound agent attempt still proves it is the
    // live attempt, but skips the catalog and admin reads
    // that building the tool surface costs on every tools/* POST.
    if (
      c.req.method === "POST" &&
      grant.principalKind === "agent_attempt" &&
      typeof grant.metadata?.sessionId === "string" &&
      (await isProtocolOnlyMcpRequest(boundedRequest))
    ) {
      await requireLiveAgentAttemptGrant(routeDeps, grant);
      const transport = createApiMcpTransport({
        enableJsonResponse: true,
      });
      const mcp = buildOpenGeniMcpProtocolServer(grant);
      try {
        await mcp.connect(transport);
        return await handleMcpRequestWithClientAbort(transport, boundedRequest, c.req.raw.signal);
      } finally {
        await mcp.close().catch(() => undefined);
      }
    }
    // Admin actions dispatch back into this API as a person. Capture the
    // context now, before this request takes on the agent's database and
    // billing scope, so none of it carries into those actions.
    const outsideAgentContext = AsyncLocalStorage.snapshot();
    // The agent-attempt context, this route check, and a tool's own entry check
    // re-read the same caller session and attempt; share those reads.
    return await withSessionAuthorizationReadReuse((reads) =>
      withAccessGrantSessionRlsContext(routeDeps, grant, async () => {
        const boundSessionId = grant.metadata?.sessionId;
        const authorizeBoundSession = async () => {
          if (typeof boundSessionId !== "string") return;
          try {
            await requireSessionAuthorization(routeDeps, grant, {
              sessionId: boundSessionId,
              operation: "session.first_party_mcp.call",
              surface: "first_party_mcp",
            });
          } catch (error) {
            if (error instanceof SessionAuthorizationDeniedError) {
              throw new HTTPException(404, { message: "session not found" });
            }
            if (error instanceof SessionAuthorizationUnavailableError) {
              throw new HTTPException(503, {
                message: "session authorization is unavailable",
              });
            }
            throw error;
          }
        };
        const transport = createApiMcpTransport({
          enableJsonResponse: true,
        });
        if (c.req.method === "GET" || !grantUsesAttemptScopedMcp(grant)) {
          await authorizeBoundSession();
          if (c.req.method === "GET") return unsupportedGet();
          reads.handOffToToolDispatch();
          const prepared = await prepareWorkspaceToolGatewayForMcpRequest(
            boundedRequest,
            (options) => prepareWorkspaceToolGateway(routeDeps, authorization, options),
          );
          const mcp = buildWorkspaceToolGatewayMcpServer(prepared, grant, routeDeps.observability);
          try {
            await mcp.connect(transport);
            return await handleMcpRequestWithClientAbort(
              transport,
              boundedRequest,
              c.req.raw.signal,
            );
          } finally {
            await Promise.allSettled([mcp.close(), prepared.close()]);
          }
        }
        // Only the current model catalog and the app-action facts shape this
        // surface. Legacy Memory settings/selectors no longer register tools;
        // Knowledge resolves its own scope at execution. Keep the bound-session
        // check alongside these reads and before anything reaches the response.
        const sessionScope =
          typeof boundSessionId === "string"
            ? { accountId: grant.accountId, workspaceId, sessionId: boundSessionId }
            : null;
        const [, [mcpDeps, sessionFacts, fullAccess, slackBotAvailable]] =
          await alongsideAuthorization(authorizeBoundSession(), () =>
            Promise.all([
              resolveWorkspaceMcpRouteDeps(routeDeps, grant),
              // Fixed for the session's life, read together: a person started
              // it themselves, and its guided setup (a ready-made agent's setup
              // chat lists its plan tool).
              sessionScope ? sessionToolFacts(routeDeps.db, sessionScope) : null,
              // Live, as before: full access lists the tools whatever the selection.
              sessionScope
                ? resolveSessionAdminAuthority(routeDeps.db, sessionScope).then(
                    (authority) => authority !== null,
                  )
                : false,
              // Live: the bot tools are listed only while a bot is available.
              // Read only for a tool listing or a bot tool call.
              mcpRequestNeedsSlackBotAvailability(boundedRequest).then((needed) =>
                needed ? resolveSlackBotToolAvailability(routeDeps.db, grant) : undefined,
              ),
            ]),
          );
        const startedByPerson = sessionFacts?.startedByPerson ?? false;
        const setupChat = isAgentSetupChat(sessionFacts);
        reads.handOffToToolDispatch();
        const mcp = buildOpenGeniMcpServer(mcpDeps, grant, {
          requestOrigin: new URL(c.req.url).origin,
          slackBotAvailable,
          setupChat,
          organizationAuthority: authorization,
          nangoReplacedSocialProviders: nangoReplacedSocialProviders(
            await nangoBackendsFor(routeDeps.db, routeDeps.settings),
          ),
          appActions: sessionScope
            ? {
                access: {
                  origin: new URL(c.req.url).origin,
                  dispatch: (request: Request) => {
                    // The agent acts as its person but keeps its chat's origin.
                    const billingOrigin = ambientBillingOrigin();
                    if (billingOrigin) stampRequestBillingOrigin(request, billingOrigin);
                    return outsideAgentContext(async () => await app.fetch(request, c.env));
                  },
                  signal: c.req.raw.signal,
                },
                startedByPerson,
                fullAccess,
              }
            : null,
        });
        // Bind tool handlers' `extra.signal` to the HTTP client's connection: a
        // worker that drops the call (Steer/Pause) aborts a blocking tool here.
        // Each POST builds a fresh server; close it once the JSON response is
        // ready, like the gateway paths above, so it can't outlive the request.
        try {
          await mcp.connect(transport);
          return await handleMcpRequestWithClientAbort(transport, boundedRequest, c.req.raw.signal);
        } finally {
          await mcp.close().catch(() => undefined);
        }
      }),
    );
  });
}

function registerWorkspaceToolGatewayRoutes(app: Hono, routeDeps: ApiRouteDeps): void {
  // Known calls need no preceding full-catalog discovery or replica-local attestation.
  // Every targeted tool route, the Site consent prompt included, keeps the
  // caller's fresh grant: a person's request fence requires it. Organization
  // keys and external actors are re-read by the request fence itself.
  const freshToolCaller =
    (
      c: Context,
      workspaceId: string,
      authorization: Awaited<ReturnType<typeof requireAccessGrantAuthorization>>,
    ) =>
    async () => {
      const live = await requireFreshAccessGrant(c, routeDeps, workspaceId, "workspace:read");
      const original = authorization.grant;
      if (
        live.accountId !== original.accountId ||
        live.subjectId !== original.subjectId ||
        live.principalKind !== original.principalKind ||
        original.permissions.some((permission) => !hasPermission(live.permissions, permission))
      )
        throw new HTTPException(403, { message: "tool_access_changed" });
    };

  for (const operation of [
    "resolve",
    "invoke",
    "target-approvals",
    "manifest",
    "readiness",
    "site-setup",
  ] as const) {
    app.post(`/v1/workspaces/:workspaceId/tools/${operation}`, async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const authorization = await requireAccessGrantAuthorization(
        c,
        routeDeps,
        workspaceId,
        "workspace:read",
      );
      if (operation === "invoke") await requireAiProcessingConsent(c, routeDeps);
      let fence: TargetAuthorityFence | undefined;
      const options = {
        signal: c.req.raw.signal,
        ...(operation === "invoke" && claimsStoredApproval(c.req.raw)
          ? { claimStoredApproval: true }
          : {}),
        reauthorize: freshToolCaller(c, workspaceId, authorization),
        onFence: (created: TargetAuthorityFence) => {
          fence = created;
        },
      };
      const body: unknown = await c.req.json().catch(() => null);
      const schema =
        operation === "resolve"
          ? ToolGatewayResolveRequest
          : operation === "invoke"
            ? ToolGatewayInvokeRequest
            : operation === "manifest"
              ? ToolGatewayManifestRequest
              : operation === "readiness"
                ? ToolGatewaySiteReadinessRequest
                : operation === "site-setup"
                  ? ToolGatewaySiteSetupRequest
                  : ToolGatewayTargetApprovalRequest;
      parseRequestBody(schema, body, { status: 400, message: "Invalid targeted tool request" });
      c.header("cache-control", "no-store");
      const started = performance.now();
      let outcome: "ok" | "failed" | "aborted" = "failed";
      try {
        const response =
          operation === "resolve"
            ? await resolveWorkspaceToolTarget(
                routeDeps,
                authorization,
                ToolGatewayResolveRequest.parse(body),
                options,
              )
            : operation === "invoke"
              ? await invokeWorkspaceToolTarget(
                  routeDeps,
                  authorization,
                  ToolGatewayInvokeRequest.parse(body),
                  options,
                )
              : operation === "manifest"
                ? await resolveWorkspaceToolManifest(
                    routeDeps,
                    authorization,
                    ToolGatewayManifestRequest.parse(body),
                    options,
                  )
                : operation === "readiness"
                  ? await describeWorkspaceSiteToolReadiness(
                      routeDeps,
                      authorization,
                      ToolGatewaySiteReadinessRequest.parse(body),
                      options,
                    )
                  : operation === "site-setup"
                    ? await describeWorkspaceSiteToolSetup(
                        routeDeps,
                        authorization,
                        ToolGatewaySiteSetupRequest.parse(body),
                        options,
                      )
                    : await approveWorkspaceToolTarget(
                        routeDeps,
                        authorization,
                        ToolGatewayTargetApprovalRequest.parse(body),
                        options,
                      );
        c.header(
          "server-timing",
          `gw-target;dur=${(performance.now() - started).toFixed(1)};desc="${operation}"` +
            (fence
              ? `, gw-fence;dur=${fence.stats.durationMs.toFixed(1)};desc="${fence.stats.evaluations}"`
              : ""),
        );
        outcome = "ok";
        return c.json(response, operation === "target-approvals" ? 201 : 200);
      } catch (error) {
        // A caller that disconnects aborts the target work through `signal`.
        // That is a client disconnect, not a server failure: answer with the
        // client-gone convention (mcp/request-abort.ts), 499 and no body.
        if (c.req.raw.signal.aborted) {
          outcome = "aborted";
          return new Response(null, { status: 499 });
        }
        throw error;
      } finally {
        recordWorkspaceToolTargetOperation(routeDeps.observability, {
          operation,
          outcome,
          durationSeconds: (performance.now() - started) / 1000,
        });
      }
    });
  }

  // The Opengeni frame's consent prompt for a Site call: the viewer's own
  // accounts for the declared tool, or what to connect. Never Site code.
  app.post("/v1/workspaces/:workspaceId/tools/site-consent", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      routeDeps,
      workspaceId,
      "workspace:read",
    );
    const body = parseRequestBody(
      ToolGatewaySiteConsentRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "Invalid app consent request" },
    );
    c.header("cache-control", "no-store");
    return c.json(
      await describeWorkspaceSiteToolConsent(routeDeps, authorization, body, {
        signal: c.req.raw.signal,
        // Reading what the call would do prepares the viewer's route under
        // the same request fence as the call itself.
        reauthorize: freshToolCaller(c, workspaceId, authorization),
      }),
    );
  });

  // The person's own "Always allow for this Site" choices on one Site, from
  // the Opengeni frame's Site menu.
  app.post("/v1/workspaces/:workspaceId/tools/site-allowances/reset", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      routeDeps,
      workspaceId,
      "workspace:read",
    );
    const body = parseRequestBody(
      ToolGatewaySiteAllowancesResetRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "Invalid app allowances request" },
    );
    c.header("cache-control", "no-store");
    return c.json(
      await resetWorkspaceSiteToolAllowances(routeDeps, authorization, body, {
        signal: c.req.raw.signal,
        reauthorize: freshToolCaller(c, workspaceId, authorization),
      }),
    );
  });

  // Legacy calls retain their content-free, per-process catalog attestations.
  const toolGatewayCatalogAttestations = createWorkspaceToolGatewayCatalogAttestations();

  app.get("/v1/workspaces/:workspaceId/tools/catalog", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      routeDeps,
      workspaceId,
      "workspace:read",
    );
    const startedAt = performance.now();
    const prepared = await prepareAttestedWorkspaceToolGateway(
      routeDeps,
      authorization,
      toolGatewayCatalogAttestations,
    );
    try {
      const prepareMs = performance.now() - startedAt;
      recordWorkspaceToolGatewayPreparation(routeDeps.observability, {
        operation: "catalog",
        scope: "complete",
        attestation: "record",
        durationSeconds: prepareMs / 1_000,
      });
      c.header("cache-control", "no-store");
      c.header("server-timing", workspaceToolGatewayServerTiming({ prepareMs, scope: "complete" }));
      return c.json(prepared.toolGatewayCatalog);
    } finally {
      await prepared.close();
    }
  });

  app.post("/v1/workspaces/:workspaceId/tools/calls", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      routeDeps,
      workspaceId,
      "workspace:read",
    );
    await requireAiProcessingConsent(c, routeDeps);
    const parsed = parseRequestBody(ToolGatewayCallRequest, await c.req.json().catch(() => null), {
      status: 400,
      message: "Invalid tool gateway call",
    });
    const { response, timing } = await callWorkspaceToolGatewayForCaller(
      routeDeps,
      authorization,
      parsed,
      {
        attestations: toolGatewayCatalogAttestations,
        ...(routeDeps.observability ? { observability: routeDeps.observability } : {}),
        onPreparation: (preparation) =>
          recordWorkspaceToolGatewayPreparation(routeDeps.observability, {
            operation: "call",
            scope: preparation.scope,
            attestation: preparation.attestation,
            durationSeconds: preparation.prepareMs / 1_000,
          }),
      },
    );
    c.header("server-timing", workspaceToolGatewayServerTiming(timing));
    return c.json(response);
  });

  app.post("/v1/workspaces/:workspaceId/tools/approvals", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      routeDeps,
      workspaceId,
      "workspace:read",
    );
    const parsed = parseRequestBody(
      ToolGatewayApprovalRequest,
      await c.req.json().catch(() => null),
      { status: 400, message: "Invalid tool gateway approval" },
    );
    requireWorkspaceToolApprovalAuthorization(authorization);
    // The catalog only checks the digest: another server that is down is left
    // out, and the approved tool's own server stays required.
    const prepared = await prepareWorkspaceToolGateway(routeDeps, authorization, {
      callServerId: parsed.identity.serverId,
    });
    try {
      return c.json(
        await approveWorkspaceToolGatewayCall(
          prepared,
          authorization.grant,
          routeDeps.db,
          parsed,
          undefined,
          routeDeps.observability,
        ),
        201,
      );
    } finally {
      await prepared.close();
    }
  });

  app.get("/v1/workspaces/:workspaceId/tools/declarations", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      routeDeps,
      workspaceId,
      "workspace:read",
    );
    const prepared = await prepareAttestedWorkspaceToolGateway(
      routeDeps,
      authorization,
      toolGatewayCatalogAttestations,
    );
    try {
      c.header("cache-control", "no-store");
      return c.json(workspaceToolGatewayDeclarations(prepared));
    } finally {
      await prepared.close();
    }
  });
}

function registerCodemodeRoutes(app: Hono, routeDeps: ApiRouteDeps): void {
  app.all("/v1/workspaces/:workspaceId/codemode/sdk/*", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, routeDeps, workspaceId);
    const url = new URL(c.req.url);
    const prefix = `/v1/workspaces/${workspaceId}/codemode/sdk`;
    let forwarded: Request;
    try {
      const path = url.pathname.slice(prefix.length) + url.search;
      forwarded = await codemodeSessionRequest(routeDeps, grant, c.req.raw, path, (session) => {
        assertConfiguredCodemodeSessionProxyPath(session, path, c.req.method);
        const proxyTools = configuredCodemodeSessionProxyTools(routeDeps.settings, session);
        return proxyTools === null
          ? routeDeps.settings
          : { ...routeDeps.settings, allowedFirstPartyMcpTools: proxyTools };
      });
    } catch (error) {
      throw codemodeHttpError(error);
    }
    // The forwarded request drops the caller's Host and names a non-sandbox
    // path; the request it was built from already passed the local boundary.
    return app.fetch(markLocalInternalDispatch(forwarded));
  });

  app.get("/v1/workspaces/:workspaceId/codemode/catalog", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, routeDeps, workspaceId);
    if (!isCodemodeGrant(grant)) {
      throw new HTTPException(403, { message: "Codemode access denied" });
    }
    try {
      return c.json((await requireActiveCodemodeCatalog(routeDeps, grant)).catalog);
    } catch (error) {
      throw codemodeHttpError(error);
    }
  });

  app.post("/v1/workspaces/:workspaceId/codemode/calls", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, routeDeps, workspaceId);
    if (!isCodemodeGrant(grant)) {
      throw new HTTPException(403, { message: "Codemode access denied" });
    }
    const parsed = parseRequestBody(CodemodeCallRequest, await c.req.json().catch(() => null), {
      status: 400,
      message: "Invalid Codemode call",
    });
    try {
      const submission = await submitAndDispatchCodemodeCall(
        routeDeps,
        grant,
        parsed,
        c.req.raw.signal,
      );
      const terminal = ["completed", "failed", "outcome_unknown", "cancelled"].includes(
        submission.operation.state,
      );
      return c.json(submission, terminal ? 200 : 202);
    } catch (error) {
      throw codemodeHttpError(error);
    }
  });

  app.get("/v1/workspaces/:workspaceId/codemode/calls/:operationId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, routeDeps, workspaceId);
    if (!isCodemodeGrant(grant)) {
      throw new HTTPException(403, { message: "Codemode access denied" });
    }
    try {
      const operation = await readCodemodeOperation(routeDeps, grant, c.req.param("operationId"), {
        durableApproval: c.req.header("x-opengeni-codemode-capabilities") === "durable-approval-v1",
      });
      if (!operation)
        throw new HTTPException(404, {
          message: "Codemode operation not found",
        });
      return c.json(operation);
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      throw codemodeHttpError(error);
    }
  });
}

function installFallbackHandlers(
  app: Hono,
  routeDeps: ApiRouteDeps,
  correlationIds: WeakMap<Context, string>,
  logHttpFailure: (c: Context, status: number, code: ErrorCode, error?: unknown) => void,
): void {
  app.notFound((c) => {
    if (!new URL(c.req.url).pathname.startsWith("/v1/")) return c.text("Not Found", 404);
    const requestId = correlationIds.get(c) ?? crypto.randomUUID();
    return c.json(
      ErrorEnvelope.parse({
        error: {
          status: 404,
          code: "not_found",
          message: "Resource not found.",
          retryable: false,
          requestId,
        },
      }),
      404,
    );
  });

  app.onError(async (rawError, c) => {
    const requestId = correlationIds.get(c) ?? crypto.randomUUID();
    c.header(OPENGENI_CORRELATION_HEADER, requestId);
    if (new URL(c.req.url).pathname.startsWith("/v1/")) {
      c.header(OPENGENI_API_CONTRACT_HEADER, OPENGENI_API_CONTRACT_REVISION);
    }
    // Archives remain read-only through the existing Send/Steer/control paths.
    const importErrorResponse = archivedSessionImportErrorResponse(c, rawError);
    if (importErrorResponse) return importErrorResponse;
    // One central mapping for every Send/Steer/control route: a bounded
    // control-prefix wait that expired is a known, retryable, not-applied 503.
    const error =
      rawError instanceof OrganizationIntegrationDeniedError ||
      rawError instanceof SessionRepositoryRemovedError
        ? new HTTPException(403, { message: rawError.message })
        : rawError instanceof PersonalWorkspacesOffError
          ? new ApiHttpError(403, {
              code: "forbidden",
              message: rawError.message,
              retryable: false,
              outcomeUnknown: false,
              details: { code: rawError.code },
            })
          : (missingPermissionHttpError(rawError) ??
            agentAttemptStaleHttpError(rawError, c.req.raw) ??
            sessionMissingHttpError(rawError, c.req.url, c.req.method) ??
            authenticationRequiredHttpError(rawError) ??
            sessionUsageLimitHttpError(rawError) ??
            allowanceExhaustedHttpError(rawError) ??
            insufficientCreditsHttpError(rawError) ??
            subscriptionSettingsLockedHttpError(rawError) ??
            workspaceControlBusyHttpError(rawError) ??
            regionRestrictedHttpError(rawError) ??
            scheduledTaskTargetAccessHttpError(rawError) ??
            scheduledTaskSyncHttpError(rawError) ??
            agentConfigHttpError(rawError) ??
            modelUnavailableHttpError(rawError) ??
            modelPolicyRefusedHttpError(rawError) ??
            githubRepositoryUnavailableHttpError(rawError) ??
            connectionAccountSelectionHttpError(rawError) ??
            (rawError instanceof UnsupportedLatencyModeError
              ? new ApiHttpError(422, {
                  code: "validation_failed",
                  message: rawError.message,
                  retryable: false,
                  outcomeUnknown: false,
                  details: {
                    code: rawError.code,
                    modelId: rawError.modelId,
                    latencyMode: rawError.latencyMode,
                    allowedLatencyModes: [...rawError.allowedLatencyModes],
                  },
                })
              : null) ??
            requestBodyValidationHttpError(rawError) ??
            invalidPathIdentifierHttpError(rawError, new URL(c.req.url).pathname) ??
            databaseUnavailableHttpError(rawError, c.req.method) ??
            databaseContentionHttpError(rawError, c.req.method) ??
            rawError);
    const apiError = error instanceof ApiHttpError ? error : null;
    const status = httpStatusForError(error);
    const code: ErrorCode = apiError?.code ?? errorCodeForStatus(status);
    if (status >= 500) logHttpFailure(c, status, code, rawError);
    if (
      apiError?.details?.code === DATABASE_UNAVAILABLE_ERROR_DETAIL_CODE ||
      apiError?.details?.code === DATABASE_CONTENTION_ERROR_DETAIL_CODE
    ) {
      c.header("retry-after", "1");
    }
    // A refusal that names when to retry (a sandbox limit, a rate limit)
    // says so in the standard header too, for clients that honor it.
    const retryAfterSeconds = apiErrorRetryAfterSeconds(apiError);
    if (retryAfterSeconds !== null) c.header("retry-after", String(retryAfterSeconds));
    const purchaseCode = apiError?.details?.code;
    const nativePurchaseMessage =
      apiError && typeof purchaseCode === "string"
        ? neutralPurchaseRefusalMessage(
            purchaseCode,
            apiError.message,
            /\/recordings(?:\/|$)/u.test(c.req.path) ? "transcription" : "model",
          )
        : null;
    const hidePurchase = nativePurchaseMessage !== null && (await isNativeIosRequest(c, routeDeps));
    const details =
      hidePurchase && apiError?.details
        ? Object.fromEntries(Object.entries(apiError.details).filter(([key]) => key !== "action"))
        : apiError?.details;
    const envelope = ErrorEnvelope.parse({
      error: {
        status,
        code,
        message: apiError
          ? (boundedPublicMessage(hidePurchase ? nativePurchaseMessage : apiError.message) ??
            "Request failed.")
          : publicErrorMessage(error, status),
        retryable: apiError?.retryable ?? retryableHttpStatus(status),
        ...((apiError?.outcomeUnknown ?? mutationOutcomeUnknown(error, c.req.method))
          ? { outcomeUnknown: true }
          : {}),
        requestId,
        ...(details ? { details } : {}),
      },
    });
    return c.json(envelope, status as ContentfulStatusCode);
  });
}

export function createAppComposition(
  deps: AppDependencies,
  lifecycle: {
    /** A router alone cannot own a background charge loop. Only opt in when
     * the host will call stopBillingAutoTopUps before closing its database.
     * The daily Entra SSO check runs with it. */
    startBillingAutoTopUps?: boolean;
  } = {},
): {
  app: Hono;
  routeDeps: ApiRouteDeps;
  /** One pass renewing the holds of the browsers agent sessions hold; the
   * server runs it on a timer (see `startBrowserHoldRenewalPump`). */
  renewBrowserHolds: () => Promise<BrowserHoldRenewal>;
  /** Stop admission synchronously, then drain the current top-up pass (and
   * Entra SSO check) before closing the database. Embedded composition owners
   * must call this too. */
  stopBillingAutoTopUps: () => Promise<void>;
} {
  assertOrganizationUserSetupQueryTransportConfigured(deps.settings);

  // The request-scoped workspace control-prefix budget is validated once by
  // @opengeni/config at boot; install it for every request-scoped db command
  // (Send/Steer/control/queue/settings/delete) built by this app.
  configureWorkspaceControlRequestLockTimeoutMs(deps.settings.workspaceControlLockTimeoutMs);

  // Child lifecycle notice producers (human-input/approval resolutions, direct
  // Pause) run inside API-originated db commands; install the boot-validated
  // rollout flag once for this process.
  configureChildLifecycleNotices({ enabled: deps.settings.childLifecycleNoticesEnabled });

  // Model policies that include newer models read catalog predecessors in
  // subscription funding checks too.
  configurePolicyPredecessorResolver(deploymentPolicyPredecessorResolver(deps.db, deps.settings));

  // Internal accounts on the billing terms from before the app/API split.
  configureBillingLegacyAccounts(deps.settings.billingLegacyAccountIds);

  // Saved secret values in tool output are fingerprinted with this key, the
  // same in every API and worker process (docs/secrets.md).
  configureSecretRedactionKey(environmentsEncryptionKeyBytes(deps.settings));

  configureStoredCommandOutputRedaction({
    enabled: deps.settings.storedCommandOutputRedactionEnabled,
  });

  // Sessions created by this process freeze their code_search decision from
  // the boot-parsed deployment policy.
  configureCodeSearchDeploymentPolicy(codeSearchDeploymentPolicy(deps.settings));

  const observability =
    deps.observability ?? createObservability(deps.settings, { component: "api" });

  const managedEmailTransport =
    deps.managedEmailTransport ?? createManagedEmailTransport(deps.settings, observability);

  assertManagedEmailTransportMetadata(managedEmailTransport);

  // Connect attempt state lives in the db layer; count its committed
  // transitions with bounded provider/state labels (integration-connect-metrics).
  setConnectAttemptTransitionObserver((transition) =>
    observeConnectAttemptTransition(observability, transition),
  );

  // Readiness checks that couldn't run (and so didn't hold a trigger back).
  setSetupReadinessMetricsSink(observability);

  const managedAuthNewSignupsGate = createManagedAuthNewSignupsGate({
    db: deps.db,
    settings: deps.settings,
    observability,
  });

  const firstAccountSetupGate = createDatabaseFirstAccountSetupGate(deps.db, deps.settings);

  const managedAuth =
    deps.managedAuth ??
    createManagedAuth(deps.settings, deps.db, managedEmailTransport, {
      observability,
      newSignupsGate: managedAuthNewSignupsGate,
      firstAccountSetupGate,
    });

  const managedAuthSessionAdapter =
    deps.managedAuthSessionAdapter ??
    (managedAuth ? createBetterAuthSessionAdapter(managedAuth, deps.db) : null);

  if (managedAuth) startManagedSignInNotificationDelivery(deps.db, managedEmailTransport);

  const objectStorage =
    deps.objectStorage === undefined ? createObjectStorage(deps.settings) : deps.objectStorage;

  let documentServices: DocumentServices | null = deps.documentServices ?? null;

  const getDocumentServices = () => {
    documentServices ??= createDocumentServices(deps.settings);
    return documentServices;
  };

  // The Knowledge embedder for availability answers; none when it cannot be built.
  const configuredEmbedder = () => {
    try {
      return getDocumentServices().embedder;
    } catch {
      return null;
    }
  };

  const documentIndexer = deps.documentIndexer ?? {
    indexDocument: async ({
      accountId,
      workspaceId,
      documentId,
      authorityKind,
      authorityWorkspaceId,
      authoritySubjectId,
    }: {
      accountId: string;
      workspaceId: string;
      documentId: string;
      authorityKind: import("@opengeni/contracts").DocumentAuthorityKind;
      authorityWorkspaceId: string | null;
      authoritySubjectId: string | null;
    }) => {
      if (!objectStorage) {
        throw new HTTPException(503, {
          message: "object storage is not configured",
        });
      }
      const context = await rlsContextForWorkspace(deps.db, workspaceId);
      if (context.accountId !== accountId) {
        throw new Error("document account/workspace authority mismatch");
      }
      // This is a metadata-only authority-tuple fence. Workspace and
      // organization documents intentionally have no authority subject, so a
      // viewer-scoped public read cannot supply the immutable human needed for
      // Drive ACL evaluation. The byte boundary below reconstructs that
      // subject from the stored document through indexDocumentNow.
      const claimedDocument = await getDocumentForIndexing(deps.db, workspaceId, documentId);
      if (
        !claimedDocument ||
        claimedDocument.authorityKind !== authorityKind ||
        claimedDocument.authorityWorkspaceId !== authorityWorkspaceId ||
        claimedDocument.authoritySubjectId !== authoritySubjectId
      ) {
        throw new Error("document authority changed before indexing");
      }
      const document = await indexDocumentNow(
        deps.db,
        objectStorage,
        workspaceId,
        documentId,
        getDocumentServices(),
        { viewerSubjectId: authoritySubjectId },
      );
      if (
        document.authorityKind !== authorityKind ||
        document.authorityWorkspaceId !== authorityWorkspaceId ||
        document.authoritySubjectId !== authoritySubjectId
      ) {
        throw new Error("document authority changed before indexing");
      }
      return document;
    },
  };

  // The API process's own agent-loop-free sandbox client — the API-direct
  // control-plane seam. Constructed from settings (resumes boxes by id
  // in-process) unless a client was injected (tests). resumeBoxById is always
  // concrete for routes; it throws SandboxResumeError when sandboxBackend=none.
  const sandboxClient = deps.sandboxClient ?? createApiSandboxClient(deps.settings);

  const resumeBoxById = deps.resumeBoxById ?? makeResumeBoxById(sandboxClient);

  if (
    managedAuth &&
    deps.settings.managedAuthSessionSetMode !== "legacy" &&
    !managedAuthReaperDatabases.has(deps.db as object)
  ) {
    managedAuthReaperDatabases.add(deps.db as object);
    const timer = setInterval(() => {
      void Promise.all([
        reapManagedAuthIsolatedSessions(deps.db, 100),
        reapExpiredManagedAuthSessionSets(deps.db, 100),
      ]).catch((error) => {
        observability.error("Managed isolated-auth orphan reap failed", {
          error,
          errorClass: error instanceof Error ? error.name : "UnknownError",
        });
      });
    }, MANAGED_AUTH_REAPER_INTERVAL_MS);
    (timer as ReturnType<typeof setInterval> & { unref?: () => void }).unref?.();
  }

  if (deps.transcription === undefined) {
    reportVoiceInputPricingIssues(deps.settings, observability);
  }

  const speechToText =
    deps.speechToText ??
    createSpeechToTextDeployment(
      { settings: deps.settings, db: deps.db },
      deps.codexFetch ? { codexFetch: deps.codexFetch } : {},
    );

  const transcription =
    deps.transcription === undefined
      ? createTranscriptionService({
          settings: deps.settings,
          db: deps.db,
          deployment: speechToText,
          ...(deps.codexFetch ? { codexFetch: deps.codexFetch } : {}),
          log: (message, attributes) => observability.error(message, attributes),
          warn: (message, attributes) => observability.warn(message, attributes),
        })
      : deps.transcription;

  const transcriptionSegmenter =
    deps.transcriptionSegmenter === undefined
      ? createFfmpegTranscriptionSegmenter({
          ffmpegPath: deps.settings.voiceInputFfmpegPath,
        })
      : deps.transcriptionSegmenter;

  const modelCalls =
    deps.modelCalls === undefined
      ? createModelCallService({
          db: deps.db,
          settings: deps.settings,
          ...(deps.catalogSourceSettings
            ? { catalogSourceSettings: deps.catalogSourceSettings }
            : {}),
          entitlements: deps.entitlements ?? null,
          ...(deps.codexFetch ? { codexFetch: deps.codexFetch } : {}),
          log: (message, attributes) => observability.error(message, attributes),
          usageLimitMetrics: observability,
        })
      : deps.modelCalls;

  registerProductUsageMetricBaselines(observability);

  // Server-side presence counts managed people, so it exists only where
  // canonical managed browser sessions exist. Writes are batched off the
  // request path; see packages/core/src/user-presence.ts.
  const userPresence =
    deps.userPresence !== undefined
      ? deps.userPresence
      : deps.settings.productAccessMode === "managed"
        ? createUserPresenceRecorder({ db: deps.db, observability })
        : null;

  const routeDeps: ApiRouteDeps = {
    ...deps,
    resolveCatalogSettings: () => resolveCatalogSettings(deps.db, deps.settings),
    observability,
    userPresence,
    githubStateSecret: deps.githubStateSecret ?? signedStateSecret(deps.settings, observability),
    managedAuth,
    managedAuthSessionAdapter,
    managedEmailTransport,
    objectStorage,
    documentIndexer,
    getDocumentServices,
    speechToText,
    transcription,
    transcriptionSegmenter,
    modelCalls,
    decisions:
      deps.decisions === undefined
        ? createDecisionCallService({
            db: deps.db,
            settings: deps.settings,
            log: (message, attributes) => observability.error(message, attributes),
          })
        : deps.decisions,
    ...(sandboxClient ? { sandboxClient } : {}),
    resumeBoxById,
    // Repositories a person's message names are attached with it.
    messageRepositories:
      deps.messageRepositories !== undefined
        ? deps.messageRepositories
        : createMessageNamedRepositoryResolver(() => routeDeps),
  };

  // Every readiness check (routes, Opengeni's own tools, app sync, an admin's
  // resume) reads the GitHub App as the GitHub integration page does.
  setGitHubAppBindingReader(routeDeps.db, githubAppBoundReader(routeDeps));

  const app = new Hono();

  // Body/auth middleware may replace c.req.raw. The Hono context remains the
  // same for the response, diagnostic and completion log of this request.
  const correlationIds = new WeakMap<Context, string>();

  const loggedHttpFailures = new WeakSet<Context>();

  const logHttpFailure = (c: Context, status: number, code: ErrorCode, error?: unknown) => {
    if (loggedHttpFailures.has(c)) return;
    loggedHttpFailures.add(c);
    const correlationId = correlationIds.get(c) ?? crypto.randomUUID();
    const route = routeLabel(new URL(c.req.url).pathname, registeredHandlerRoutePath(c));
    const input =
      error === undefined
        ? null
        : {
            code: "http_request_failed" as const,
            stage: "http.request" as const,
            error,
          };
    const diagnostic = input ? failureDiagnostic(input, deps.settings.deploymentRevision) : null;
    // Diagnostics and logging are observers, never a new response failure.
    try {
      if (input && diagnostic) {
        observability.recordFailureDiagnostic({ ...input, diagnosticId: diagnostic.diagnosticId });
      }
    } catch {
      /* Preserve the original error response if the diagnostic sink fails. */
    }
    try {
      // An internal error no route mapped to a response says why in the server
      // log only (scrubbed and bounded); the response stays generic.
      const causeMessage =
        status === 500 &&
        code === "internal_error" &&
        error !== undefined &&
        !(error instanceof ApiHttpError) &&
        !(error instanceof HTTPException)
          ? errorCauseMessage(error)
          : undefined;
      observability.error("HTTP request failed", {
        method: c.req.method,
        route,
        status,
        correlationId,
        errorCode: code,
        errorClass: "HttpOperationError",
        origin: "api",
        reasonKind: diagnostic?.causes[0]?.kind ?? "Response",
        ...(diagnostic ? { diagnosticId: diagnostic.diagnosticId } : {}),
        ...(error === undefined ? {} : errorCauseAttributes(error)),
        ...(causeMessage === undefined ? {} : { causeMessage }),
      });
      observability.incrementCounter({
        name: "opengeni_http_errors_total",
        help: "Total Opengeni HTTP request failures by bounded route, status, and stable code.",
        labels: { route, status: String(status), code },
      });
    } catch {
      /* Preserve the original error response if the logger fails. */
    }
  };

  // Every API response, including errors, Better Auth and streams, tells the
  // browser never to sniff a different content type. Set after the handler
  // ran so it covers responses a route built itself; a route's own value wins.
  app.use("*", async (c, next) => {
    await next();
    if (!c.res.headers.has("x-content-type-options")) {
      c.header("x-content-type-options", "nosniff");
    }
  });

  // A trusted in-process dispatcher (a published Site, an organization
  // action) fixed who pays for this exact request; read it before any
  // middleware rebuilds the Request.
  app.use("*", async (c, next) => {
    const billingOrigin = requestBillingOrigin(c.req.raw);
    if (billingOrigin) {
      await withBillingOriginOverride(billingOrigin, next);
      return;
    }
    await next();
  });

  app.use("*", async (c, next) => {
    const correlationId =
      boundedCorrelationId(c.req.header(OPENGENI_CORRELATION_HEADER)) ?? crypto.randomUUID();
    correlationIds.set(c, correlationId);
    c.header(OPENGENI_CORRELATION_HEADER, correlationId);
    await next();
    // A Response a route built itself replaces the prepared headers unless a
    // later middleware materialized the response first; keep the id either way.
    if (!c.res.headers.has(OPENGENI_CORRELATION_HEADER)) {
      c.header(OPENGENI_CORRELATION_HEADER, correlationId);
    }
  });

  // Unauthenticated local mode: admit only requests addressed to this computer
  // and, when a browser sent them, from this stack's web app (see
  // http/local-browser-boundary.ts). Runs before CORS so a refused preflight
  // carries no CORS grant, and logs each distinct refused Host or Origin once
  // because the browser shows only a generic CORS error. Null outside local
  // development.
  const localBrowserBoundary = createLocalBrowserBoundary(deps.settings, {
    warn: (message, attributes) => observability.warn(message, attributes),
  });

  if (localBrowserBoundary) {
    app.use("*", async (c, next) => {
      const rejection = localBrowserBoundary.rejection(c.req.raw);
      if (rejection) {
        throw new ApiHttpError(rejection.status, {
          code: "forbidden",
          message: rejection.message,
          retryable: false,
          details: { code: rejection.code },
        });
      }
      await next();
    });
  }

  // Better Auth keys its rate limits and session addresses on a request
  // header. Drop any caller-supplied copy everywhere and stamp the trusted
  // source address on managed-auth routes before any route derives a Better
  // Auth request from this one.
  app.use("*", async (c, next) => {
    replaceTrustedClientAddressHeader(c, deps.settings, c.req.path.startsWith("/v1/auth/"));
    await next();
  });

  // While the Better Auth secret rotates, a sign-in cookie signed under the
  // retired secret is re-signed under the current one before anything reads
  // it, so nobody is signed out by the switch. Off outside a rotation.
  const [currentManagedAuthSecret, ...retiredManagedAuthSecrets] =
    resolveBetterAuthVerificationSecrets(deps.settings);

  if (managedAuth && currentManagedAuthSecret && retiredManagedAuthSecrets.length > 0) {
    // A failed Better Auth start fails its own routes; re-signing then stays off.
    const cookieNames = managedAuth.$context.then(
      (context) => managedAuthCookieNames(context.authCookies),
      (error: unknown) => {
        observability.warn("Better Auth cookie re-signing is off: Better Auth failed to start", {
          error: error instanceof Error ? error.name : "unknown",
        });
        return null;
      },
    );
    app.use("*", async (c, next) => {
      const names = await cookieNames;
      if (names) {
        resignRetiredManagedAuthCookies(
          c.req.raw.headers,
          currentManagedAuthSecret,
          retiredManagedAuthSecrets,
          names,
        );
      }
      await next();
    });
  }

  app.use("*", async (c, next) => {
    const oauthToken = mcpOAuthBearerToken(c.req.raw);
    if (
      oauthToken &&
      (!deps.settings.mcpOauthEnabled || !isMcpOAuthResourcePath(new URL(c.req.url).pathname))
    ) {
      c.header("www-authenticate", 'Bearer error="invalid_token"');
      return c.json({ error: "invalid_token" }, 401);
    }
    await next();
  });
  installCors(deps, app, localBrowserBoundary);
  const standardRequestBodyLimit = bodyLimit({
    maxSize: apiRequestBodyLimitBytes(deps.settings),
    onError: (c) =>
      c.json({ code: "PAYLOAD_TOO_LARGE", message: "Request body is too large." }, 413),
  });

  app.use("*", async (c, next) => {
    // Git packfiles must stay streaming and can legitimately exceed the JSON
    // request ceiling. The exact closed broker routes apply their own method,
    // content-type, authority, and idle-deadline checks.
    const pathname = new URL(c.req.url).pathname;
    if (
      isPersonalGitHubGitBrokerRequest(c.req.method, pathname) ||
      isPersonalGitHubGatewayRequest(pathname)
    ) {
      await next();
      return;
    }
    // The anonymous web beacons, the OAuth protocol posts, and Site Data
    // uploads enforce their own limits on the streamed body; the generic
    // ceiling would buffer far more first.
    if (
      isClientErrorReportRequest(c.req.method, pathname) ||
      isAnalyticsConsentReportRequest(c.req.method, pathname) ||
      isMcpOAuthProtocolPostRequest(c.req.method, pathname) ||
      isSessionHistoryImportRequest(c.req.method, pathname) ||
      isSiteDataFileUploadRequest(c.req.method, pathname)
    ) {
      await next();
      return;
    }
    return await standardRequestBodyLimit(c, next);
  });

  // Large catalog, capture, and session-list responses are on the browser's
  // critical path. Compress JSON at the API boundary while leaving SSE and
  // other streaming transports byte-for-byte unchanged.
  const compressJson = compress({
    encoding: "gzip",
    contentTypeFilter: /^application\/json(?:;|$)/i,
  });

  app.use("/v1/*", async (c, next) => {
    await compressJson(c, next);
    if (/^application\/json(?:;|$)/i.test(c.res.headers.get("content-type") ?? "")) {
      c.res.headers.set("vary", appendVary(c.res.headers.get("vary"), "Accept-Encoding"));
    }
  });
  installRequestCompletionLog(deps, app, observability, correlationIds, logHttpFailure);
  const accessKeyBoundary = requireAccessKey(deps.settings);

  app.use("*", async (c, next) => {
    // Git's credential helper supplies the exact encrypted broker bearer in
    // Authorization. It cannot also supply the deployment access key, and the
    // route performs its own attempt-bound authorization before every use.
    const pathname = new URL(c.req.url).pathname;
    if (
      isPersonalGitHubGitBrokerRequest(c.req.method, pathname) ||
      isPersonalGitHubGatewayRequest(pathname)
    ) {
      await next();
      return;
    }
    return await accessKeyBoundary(c, next);
  });
  installApiRequestGuards(deps, app, observability, correlationIds);
  // Every Opengeni MCP endpoint, registered before any of them: EU-only
  // content never answers an Opengeni workspace that isn't EU-only.
  app.use("/v1/*", callingWorkspaceContentFlowGuard(routeDeps));

  // Owners and admins confirm admin changes with a recent passkey; runs after
  // personal API keys and agents acting as a person are stamped.
  app.use("/v1/*", adminStepUpGuard(routeDeps));

  // These product-owned auth routes must be registered before Better Auth's
  // wildcard handler or the provider returns its own 404 first.
  registerManagedOnboardingRoutes(app, routeDeps);

  registerManagedAuthSessionSetRoutes(app, routeDeps);

  registerManagedSignInMethodRoutes(app, routeDeps);

  registerManagedPasskeyRoutes(app, routeDeps, { newSignupsGate: managedAuthNewSignupsGate });

  registerNativeAppAuthRoutes(app, routeDeps);

  registerAiProcessingConsentRoutes(app, routeDeps);

  registerAppearanceRoutes(app, routeDeps);

  registerModelPickerPreferencesRoutes(app, routeDeps);

  registerAccountDeletionRoutes(app, routeDeps);

  registerConsoleSignInRoutes(app, routeDeps);
  registerManagedAuthHandler(
    deps,
    app,
    routeDeps,
    observability,
    managedAuth,
    managedAuthNewSignupsGate,
    managedAuthSessionAdapter,
  );
  app.get("/healthz", (c) => {
    const warnings = githubAppBotIdentityWarnings(deps.settings);
    return c.json({
      service: deps.settings.serviceName,
      environment: deps.settings.environment,
      deploymentRevision: deps.settings.deploymentRevision,
      ...(deps.settings.serverVersion ? { serverVersion: deps.settings.serverVersion } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      ok: true,
    });
  });

  // Kept across probes; dependencies are read when a probe runs, as before.
  const catalogReady = readinessCatalogCheck(deps);
  app.get("/readyz", async (c) => {
    const result = await runReadinessChecks(readinessChecks(deps, catalogReady), 2_000);
    return c.json(result, result.ok ? 200 : 503);
  });

  app.get("/traffic-readyz", async (c) => {
    const { db } = readinessChecks(deps, catalogReady);
    const result = await runReadinessChecks({ db }, 2_000);
    return c.json(result, result.ok ? 200 : 503);
  });

  if (publicListenerServesMetrics(deps.settings)) {
    registerPrometheusMetricsRoute(app, observability, () =>
      automationRunMetrics(deps.db, deps.settings),
    );
  }

  registerMcpOAuthRoutes(app, routeDeps);

  registerClientErrorRoutes(app, { observability, settings: deps.settings });

  // The external origins the console's Content-Security-Policy must allow;
  // the web server reads them (see http/console-content-security.ts).
  let consoleContentSecurity: {
    expiresAt: number;
    value: Promise<ConsoleContentSecuritySources>;
  } | null = null;

  app.get(CONSOLE_CONTENT_SECURITY_PATH, async (c) => {
    const now = Date.now();
    if (!consoleContentSecurity || consoleContentSecurity.expiresAt <= now) {
      const value = resolveCatalogSettings(deps.db, deps.settings)
        .then((resolved) => resolved.settings)
        .catch(() => undefined)
        .then((catalogSettings) =>
          consoleContentSecuritySources({
            settings: deps.settings,
            ...(catalogSettings ? { catalogSettings } : {}),
            objectStorage: routeDeps.objectStorage,
            liveTranscriptionOrigins: [...speechToText.registry.values()].flatMap(
              (provider) => provider.liveOrigins ?? [],
            ),
          }),
        );
      consoleContentSecurity = { expiresAt: now + 60_000, value };
    }
    c.header("cache-control", "no-store");
    return c.json(await consoleContentSecurity.value);
  });

  registerImageProxyRoutes(app, routeDeps);

  registerAnalyticsConsentRoutes(app, { observability, settings: deps.settings });
  registerClientConfigRoute(
    deps,
    app,
    routeDeps,
    observability,
    managedAuthNewSignupsGate,
    transcription,
    firstAccountSetupGate,
    transcriptionSegmenter,
    objectStorage,
    configuredEmbedder,
  );
  registerOrganizationMcpRoute(deps, app, routeDeps, observability);
  registerWorkspaceMcpRoute(deps, app, routeDeps);
  registerWorkspaceToolGatewayRoutes(app, routeDeps);
  registerCodemodeRoutes(app, routeDeps);
  registerConnectCallbackReturns(app, routeDeps);

  registerFileRoutes(app, routeDeps);

  registerSessionArtifactAssociationRoutes(app, routeDeps);

  registerApiKeyRoutes(app, routeDeps);

  registerOrganizationMcpConnectionRoutes(app, routeDeps);

  registerPersonalApiKeyRoutes(app, routeDeps);

  registerOrganizationServiceAccountRoutes(app, routeDeps);

  registerBillingRoutes(app, routeDeps);

  registerBrowserIdentityRoutes(app, routeDeps);

  const interactionSecrets = createVaultInteractionSecretsPort({
    db: routeDeps.db,
    encryptionKey: environmentsEncryptionKeyBytes(routeDeps.settings) ?? null,
    providersFor: (workspaceId, subjectId, principal) =>
      vaultProviderRegistryFor(routeDeps, {
        workspaceId,
        subjectId,
        ...(principal
          ? {
              executionContext: {
                sessionId: principal.sessionId,
                turnId: principal.turnId,
                attemptId: principal.attemptId,
              },
            }
          : {}),
      }),
    log: (event, fields) => console.warn(event, fields),
  });

  const browserSessionRoutes = registerBrowserSessionRoutes(app, routeDeps, { interactionSecrets });

  registerComputerSessionRoutes(app, routeDeps, { interactionSecrets });

  registerDocumentRoutes(app, routeDeps);

  registerKnowledgeRoutes(app, routeDeps);

  registerGitHubRoutes(app, routeDeps);

  registerInstallRoutes(app, routeDeps);

  registerDesktopDistributionRoutes(app, routeDeps);

  registerInteractionResourceRoutes(app, routeDeps);

  registerWorkspaceRoutes(app, routeDeps);

  registerPersonalInstructionRoutes(app, routeDeps);

  registerUsageAllowanceRoutes(app, routeDeps);

  registerOfficeWorkbookRoutes(app, routeDeps);

  registerInsightsRoutes(app, routeDeps);

  registerInsightsUsageRoutes(app, routeDeps);

  registerWorkspaceInstructionPolicyRoutes(app, routeDeps);

  registerWorkspaceLearningRoutes(app, routeDeps);

  registerCompanyProfileRoutes(app, routeDeps);

  registerCompanyBrainRoutes(app, routeDeps);

  registerSlackTaskPolicyRoutes(app, routeDeps);

  registerSlackBotAccessRoutes(app, routeDeps);

  registerSlackAgentRoutes(app, routeDeps);

  registerSlackAgentUpdateRoutes(app, routeDeps);

  registerWorkspaceStateRoutes(app, routeDeps);

  registerMemorySlackPublicationRoutes(app, routeDeps);

  registerWorkspaceArtifactRoutes(app, routeDeps);

  registerSiteDataRoutes(app, routeDeps);

  registerAppSyncRoutes(app, routeDeps);

  registerAppWebhookRoutes(app, routeDeps);

  registerAppServerRoutes(app, routeDeps);

  registerSitePublishingRoutes(app, routeDeps);

  registerSiteRuntimeRoutes(app, routeDeps);

  registerArtifactCatalogRoutes(app, routeDeps);

  registerSiteSqlRoutes(app, routeDeps);

  setAppSyncHooks(APP_PACKAGE_SYNC_HOOKS);

  registerAppPackageRoutes(app, routeDeps);

  registerAppTemplateRoutes(app, routeDeps);

  registerPreferenceRegistryRoutes(app, routeDeps);

  registerSocialRoutes(app, routeDeps);

  registerPersonalGitHubRoutes(app, routeDeps);

  registerPersonalGitHubGitBrokerRoutes(app, routeDeps);

  registerPersonalGitHubGatewayRoutes(app, routeDeps);

  registerConnectionRoutes(app, routeDeps);

  registerNangoRoutes(app, routeDeps);

  registerWorkspaceModelKeyPriceRoutes(app, routeDeps);

  registerVaultProviderRoutes(app, routeDeps);

  registerConnectRoutes(app, routeDeps);

  registerExternalIdentityLinkRoutes(app, routeDeps);

  registerCapabilityRoutes(app, routeDeps);

  registerApiIntegrationRoutes(app, routeDeps);

  registerIntegrationFacetRoutes(app, routeDeps);

  registerCatalogAssetRoutes(app, routeDeps);

  registerAppAssetRoutes(app, routeDeps);

  registerSessionAvatarImageRoutes(app, routeDeps);

  registerEnrollmentRoutes(app, routeDeps);

  registerMachineRoutes(app, routeDeps);

  registerVaultRoutes(app, routeDeps);

  registerCredentialProfileRoutes(app, routeDeps);

  registerChannelRoutes(app, routeDeps);

  registerSidebarLayoutRoutes(app, routeDeps);

  registerRigRoutes(app, routeDeps);

  registerPluginRoutes(app, routeDeps);

  registerSkillRoutes(app, routeDeps);

  // The inbox's per-session mute routes call the session seam themselves, so
  // they register before the session module's fail-closed middleware, which
  // only classifies the session module's own paths.
  registerInboxRoutes(app, routeDeps);

  registerSessionRoutes(app, routeDeps);

  // After the session module, so its fail-closed middleware authorizes the
  // per-chat share-link routes like every other session route.
  registerSessionShareLinkRoutes(app, routeDeps);

  // The Linked panel, after the session module for the same reason.
  registerSessionLinkRoutes(app, routeDeps);

  registerSessionLinkPullRequestRoutes(app, routeDeps);

  registerSiteSessionAccessRoutes(app, routeDeps);

  registerSessionHistoryImportRoutes(app, routeDeps);

  registerFeedbackRoutes(app, routeDeps);

  registerAgentCallRoutes(app, routeDeps);

  registerWorkspaceIntegrationRoutes(app, routeDeps);

  registerOrganizationIntegrationRoutes(app, routeDeps);

  registerEntraSsoRoutes(app, routeDeps);

  registerScheduledTaskRoutes(app, routeDeps);

  registerWorkspaceAttentionRoutes(app, routeDeps);

  registerEventSourceRoutes(app, routeDeps);

  registerAutomationTemplateRoutes(app, routeDeps);

  registerBotTemplateRoutes(app, routeDeps);

  registerAgentRoutes(app, routeDeps);

  registerRecordingRoutes(app, routeDeps);

  registerCodexRoutes(app, routeDeps);

  registerOrganizationModelProviderRoutes(app, routeDeps);

  registerOrganizationDeploymentModelPriceRoutes(app, routeDeps);

  registerOrganizationCompatibleModelEndpointRoutes(app, routeDeps);

  registerOrganizationAnthropicApiKeyRoutes(app, routeDeps);

  registerOrganizationModelDefaultsRoutes(app, routeDeps);

  registerOrganizationInstructionPolicyRoutes(app, routeDeps);

  registerModelAccountSettingsRoutes(app, routeDeps);

  registerModelAccountChoiceRoutes(app, routeDeps);

  registerSessionAdminAccessRoutes(app, routeDeps);

  registerSecretRedactionRoutes(app, routeDeps);

  registerWorkspaceModelProviderRoutes(app, routeDeps);

  registerClaudeSubscriptionOAuthRoutes(app, routeDeps);

  registerOrganizationIntegrationPolicyRoutes(app, routeDeps);

  registerOrganizationConnectorRoutes(app, routeDeps);

  registerModelConnectionAccessRoutes(app, routeDeps);

  registerSuperGrokRoutes(app, routeDeps);

  registerAntigravityRoutes(app, routeDeps);

  registerClaudeSubscriptionAccountRoutes(app, routeDeps);

  registerSubscriptionUsagePoolRoutes(app, routeDeps);

  registerTranscriptionRoutes(app, routeDeps);

  registerChatCompletionRoutes(app, { ...routeDeps, modelCalls });

  registerDecisionRoutes(app, routeDeps);

  registerEditableArtifactRoutes(app, routeDeps);

  registerVideoGenerationRoutes(app, routeDeps);

  registerCanonicalHumanIdentityRoutes(app, routeDeps);

  registerOrganizationMembershipRoutes(app, routeDeps);

  registerOrganizationSessionRoutes(app, routeDeps);

  registerOrganizationAgentRoutes(app, routeDeps);

  registerConsoleRoutes(app, routeDeps);

  registerOrganizationRecoveryRoutes(app, routeDeps);

  registerUserResourceAuthorityRoutes(app, routeDeps);

  registerSlackInteractionRoutes(app, routeDeps);

  registerTeamsBotRoutes(app, routeDeps);

  registerTeamsBotReachRoutes(app, routeDeps);
  installFallbackHandlers(app, routeDeps, correlationIds, logHttpFailure);
  const billingAutoTopUps = lifecycle.startBillingAutoTopUps
    ? startBillingAutoTopUpMaintenance(routeDeps)
    : null;

  // The daily Entra SSO check runs where the Microsoft credentials are: the API process.
  const entraSsoChecks = lifecycle.startBillingAutoTopUps ? startEntraSsoChecks(routeDeps) : null;

  return {
    app,
    routeDeps,
    renewBrowserHolds: browserSessionRoutes.renewBrowserHolds,
    stopBillingAutoTopUps: async () => {
      await Promise.all([billingAutoTopUps?.stop(), entraSsoChecks?.stop()]);
    },
  };
}

function rejectionLogAttributes(rejection: HttpRejectionFacts) {
  return {
    rejectionCode: rejection.code,
    rejectionReason: rejection.reason,
    ...(rejection.fingerprint ? { rejectionFingerprint: rejection.fingerprint } : {}),
    ...(rejection.detail ? { rejectionDetail: rejection.detail } : {}),
  };
}

function managedAuthOAuthCallbackProvider(pathname: string): ManagedSignInProvider | null {
  const match = pathname.match(/^\/v1\/auth\/callback\/([a-z]+)$/u);
  return ManagedSignInProvider.safeParse(match?.[1]).data ?? null;
}

function mutationOutcomeUnknown(error: unknown, method: string): boolean {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return false;
  const cause = error instanceof HTTPException ? error.cause : error;
  return (
    cause instanceof BrowserControlTransportError || cause instanceof BrowserControlProtocolError
  );
}

export function appendVary(current: string | null, value: string): string {
  const values = (current ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!values.some((entry) => entry.toLowerCase() === value.toLowerCase())) {
    values.push(value);
  }
  return values.join(", ");
}

/** Runs the rest of the chain, then marks the response as varying by `Origin`. */
async function withVaryOrigin(c: Context, next: () => Promise<void>): Promise<void> {
  await next();
  c.header("vary", appendVary(c.res.headers.get("vary"), "Origin"));
}

const publicWorkspaceBrowserRoutePatterns = [
  /^\/v1\/workspaces\/[^/]+\/github\/connect$/,
  /^\/v1\/workspaces\/[^/]+\/github\/installations\/[^/]+\/configure$/,
  /^\/v1\/workspaces\/[^/]+\/github\/installations\/select$/,
] as const;

/** All native-workspace middleware shares one namespace boundary, not route exemption lists. */
function nativeWorkspaceMiddleware(middleware: MiddlewareHandler): MiddlewareHandler {
  return async (c, next) => {
    // Hono's wildcard also captures the external namespace. Only an actual
    // registered external handler may resolve that organization-local identity.
    // Unknown paths/methods must not fall through to a native workspace handler.
    const route = registeredHandlerRoutePath(c);
    if (route && /^\/v1\/workspaces\/external(?:\/|$)/.test(route)) {
      await next();
      return;
    }
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        c.req.param("workspaceId") ?? "",
      )
    ) {
      throw new HTTPException(404, { message: "workspace not found" });
    }
    return await middleware(c, next);
  };
}

/**
 * Whether a workspace route applies its own gate instead of the ordinary
 * actor middleware. `routingPath` is the decoded path Hono routes by
 * (`c.req.path`); it defaults to `pathname`.
 */
export function workspaceActorContextExempt(
  method: string,
  pathname: string,
  routingPath: string = pathname,
): boolean {
  // Import adapters apply their own exact create/control gates and request-local RLS in core.
  if (isSessionHistoryImportRequest(method, pathname)) return true;
  // Organization budget authority is independent of ordinary workspace
  // membership; these routes apply their own exact account/workspace gate.
  if (
    (["GET", "PUT", "DELETE"].includes(method) &&
      /^\/v1\/workspaces\/[^/]+\/allowance$/.test(pathname)) ||
    (method === "GET" && /^\/v1\/workspaces\/[^/]+\/allowance\/state$/.test(pathname)) ||
    (method === "POST" && /^\/v1\/workspaces\/[^/]+\/allowance\/grants$/.test(pathname))
  )
    return true;
  if (/^\/v1\/workspaces\/[^/]+\/mcp(?:\/(?:docs|files))?$/.test(pathname)) return true;
  // Linking a Slack account from a Slack link is for people who may have no
  // access to the workspace yet: an organization member links without it, and
  // anyone else asks for it. These routes require a managed sign-in and the
  // signed link (or the request it prepared for that person) and scope their
  // own reads and writes to the workspace. Matched on the path the request
  // is routed by, so the exemption and the handler always agree.
  if (isSlackUserLinkIntentRequest(method, routingPath)) return true;
  if (
    method === "GET" &&
    publicWorkspaceBrowserRoutePatterns.some((route) => route.test(pathname))
  ) {
    return true;
  }
  return method === "POST" && /^\/v1\/workspaces\/[^/]+\/github\/installations$/.test(pathname);
}

const SLACK_USER_LINK_INTENTS = String.raw`^/v1/workspaces/[^/]+/integrations/slack/user-link-intents`;
const slackUserLinkIntentRoutes = {
  POST: [
    new RegExp(`${SLACK_USER_LINK_INTENTS}$`),
    new RegExp(`${SLACK_USER_LINK_INTENTS}/[^/]+/(?:link|request-access|cancel)$`),
  ],
  GET: [new RegExp(`${SLACK_USER_LINK_INTENTS}/[^/]+$`)],
} as const;

function isSlackUserLinkIntentRequest(method: string, pathname: string): boolean {
  const routes = slackUserLinkIntentRoutes[method as keyof typeof slackUserLinkIntentRoutes];
  return routes?.some((route) => route.test(pathname)) ?? false;
}

function workspaceRequestRequiresCodexAccountPrevalidation(request: Request): boolean {
  return (
    request.method === "POST" &&
    /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/codex-account$/.test(new URL(request.url).pathname)
  );
}

async function validateCodexAccountTarget(request: Request): Promise<void> {
  const body = (await request
    .clone()
    .json()
    .catch(() => null)) as { target?: unknown } | null;
  if (typeof body?.target !== "string" || body.target.length === 0) {
    throw new HTTPException(400, {
      message: 'target is required ("auto" or an account id)',
    });
  }
}

/** Whether a POST carries only MCP protocol messages that touch no tool. */
async function isProtocolOnlyMcpRequest(request: Request): Promise<boolean> {
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    // The transport answers malformed bodies itself, on the full path.
    return false;
  }
  const messages = Array.isArray(body) ? body : [body];
  return messages.length > 0 && messages.every(isOpenGeniMcpProtocolOnlyMessage);
}

async function mcpRequestNeedsSlackBotAvailability(request: Request): Promise<boolean> {
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    // The transport answers malformed bodies itself; nothing is listed.
    return false;
  }
  return (Array.isArray(body) ? body : [body]).some(mcpMessageNeedsSlackBotAvailability);
}

async function requireMcpAccessGrantAuthorization(
  c: Parameters<typeof requireAccessGrant>[0],
  deps: ApiRouteDeps,
  workspaceId: string,
): Promise<Awaited<ReturnType<typeof requireAccessGrantAuthorization>>> {
  const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
  const grant = authorization.grant;
  if (hasPermission(grant.permissions, "workspace:read")) {
    return authorization;
  }
  if (isCodemodeGrant(grant)) {
    requirePermission(grant, "workspace:read");
  }
  // A worker-signed session-bound grant is allowed to reach the transport
  // without inheriting broad workspace read access. The exact session
  // authorization seam runs immediately after this gate, and tool registration
  // still exposes only capabilities permitted by the delegated grant.
  if (grant.metadata?.delegated === true && typeof grant.metadata.sessionId === "string") {
    return authorization;
  }
  requirePermission(grant, "workspace:read");
  return authorization;
}

function clientAuthConfig(
  settings: AppDependencies["settings"],
  newSignupsEnabled: boolean,
  heedeo?: { publishableKey: string; scriptUrl: string },
  setupCodeRequired = false,
) {
  if (settings.productAccessMode === "managed") {
    return {
      mode: "managedSession" as const,
      session: "cookie" as const,
      emailVerificationRequired: managedAuthRequiresEmailVerification(settings),
      newSignupsEnabled,
      passkeySignIn: managedPasskeySignInOffered({ settings }),
      passkeySignUp: managedPasskeySignUpOffered({ settings }, newSignupsEnabled),
      ...(settings.signupChallengeEnabled
        ? { signupChallengeSiteKey: settings.signupChallengeSiteKey }
        : {}),
      ...(emailSignInChallengeRequired(settings) ? { signInChallengeRequired: true } : {}),
      ...(setupCodeRequired ? { setupCodeRequired: true } : {}),
      ...(settings.managedAuthSignUpMicrosoftOnly ? { signUpMicrosoftOnly: true } : {}),
      ...(heedeo ? { heedeo } : {}),
      socialProviders: ManagedSignInProvider.options.filter((provider) =>
        managedSocialClientId(settings, provider),
      ),
    };
  }
  if (settings.productAccessMode === "configured") {
    return {
      mode: "configuredToken" as const,
      headerName: "authorization" as const,
      scheme: "bearer" as const,
    };
  }
  if (settings.authRequired) {
    return {
      mode: "deploymentKey" as const,
      headerName: "x-opengeni-access-key" as const,
    };
  }
  return { mode: "none" as const };
}

/** Configured SDK credentials cannot regain tools from widened legacy columns. */
export function configuredCodemodeSessionProxyTools(
  settings: FirstPartyMcpToolPolicySettings,
  session: Pick<Session, "agent">,
): FirstPartyMcpToolName[] | null {
  if (!session.agent) return null;
  const families = resolveAgentToolFamilies(session.agent);
  return selectableFirstPartyMcpToolPolicy(settings).allowed.filter((tool) =>
    families.allowsFirstPartyTool(tool),
  );
}

/**
 * Permissions span capabilities: project_create grants sessions:create,
 * and runtime titling grants sessions:control. Fence the endpoint family
 * too, without changing null-config routing or ordinary REST authorization.
 */
export function assertConfiguredCodemodeSessionProxyPath(
  session: Pick<Session, "id" | "agent">,
  path: string,
  method: string,
): void {
  if (!session.agent) return;
  const families = resolveAgentToolFamilies(session.agent);
  const pathname = new URL(path, "http://codemode.invalid").pathname;
  const segments = pathname.split("/").filter(Boolean);
  const verb = method.toUpperCase();
  const read = verb === "GET" || verb === "HEAD";
  const allows = (tool: FirstPartyMcpToolName) => families.allowsFirstPartyTool(tool);
  let allowed = false;
  if (pathname === "/v1/config/client") {
    allowed = read;
  } else if (segments[0] === "v1" && segments[1] === "workspaces" && segments[2] === "site-host") {
    const [surface, targetSessionId, operation] = segments.slice(3);
    if (!surface) {
      allowed = read;
    } else if (surface === "sessions") {
      const ownSession = targetSessionId === session.id;
      const targetAllowed = ownSession || families.subagents;
      if (!targetSessionId) {
        allowed = families.subagents;
      } else if (ownSession && !operation && read) {
        allowed = true;
      } else if (ownSession && !operation && verb === "PATCH") {
        allowed = allows("set_session_title");
      } else if (ownSession && operation === "background-commands") {
        allowed = read && allows("command_read");
      } else if (operation === "goal") {
        allowed = allows("goal_set") && targetAllowed;
      } else if (operation === "browser" || operation === "computer") {
        allowed = allows("browser_open") && targetAllowed;
      } else if (operation === "human-input-requests") {
        allowed = families.humanInput && targetAllowed;
      } else if (operation === "artifacts") {
        allowed = allows("artifacts_list") && targetAllowed;
      } else if (ownSession && ["fs", "git", "terminal", "workspace"].includes(operation ?? "")) {
        // Resource-derived sandbox mechanics are not platform capabilities.
        allowed = true;
      } else if (
        ["agent", "tool-policy", "mcp-servers", "mcp-credentials", "project"].includes(
          operation ?? "",
        )
      ) {
        allowed = allows("project_get") && targetAllowed;
      } else {
        allowed = families.subagents;
      }
    } else if (surface === "connect") {
      allowed = allows("custom_mcp_setup_request") && isPreparedMcpConnectPath(pathname, verb);
    } else if (surface === "files") {
      allowed = families.allowsMcpServer("files");
    } else if (surface === "skills") {
      allowed = families.skills === "manage" || (families.skills === "read" && read);
    } else if (surface === "human-input-requests") {
      allowed = families.humanInput;
    } else {
      const owners: Record<string, FirstPartyMcpToolName> = {
        "model-catalog": "sessions_list",
        "realtime-model-catalog": "sessions_list",
        "model-policy": "sessions_list",
        "gateway-custom-models": "sessions_list",
        "openrouter-custom-models": "sessions_list",
        "opper-custom-models": "sessions_list",
        "new-session-draft": "session_create",
        "session-tenancy": "session_create",
        "session-message-search": "session_events",
        "agent-topology": "sessions_list",
        projects: "project_get",
        sandboxes: "sandboxes_list",
        machines: "sandboxes_list",
        rigs: "rig_list",
        capabilities: "capability_catalog_search",
        catalog: "capability_catalog_search",
        members: "project_get",
        "member-candidates": "project_get",
        "control-events": "project_get",
        "browser-identities": "browser_identity",
        "browser-sessions": "browser_open",
        "computer-sessions": "computer_open",
        "attached-browsers": "browser_open",
        documents: "knowledge_search",
        knowledge: "knowledge_search",
        memory: "knowledge_search",
        "instruction-policy": "instruction_policy_get",
        preferences: "preference_registry_get",
        artifacts: "artifacts_list",
        "scheduled-tasks": "scheduled_tasks_list",
        automations: "scheduled_tasks_list",
        connections: "github_connect_link",
        integrations: "github_connect_link",
        github: "github_connect_link",
        social: "social_connections_list",
        mcp: "github_connect_link",
      };
      const tool = owners[surface];
      allowed = tool !== undefined && allows(tool);
    }
  }
  if (!allowed) {
    throw new HTTPException(403, {
      message: "Agent configuration does not allow this Codemode SDK operation",
    });
  }
}

function codemodeHttpError(error: unknown): HTTPException {
  // The journal admission is one idempotent transaction keyed by the
  // caller-owned operation id and is already retried in-process; every other
  // step is a read. An exhausted 40P01/40001 victim therefore committed
  // nothing and the client may resubmit the same operation id.
  const contention = databaseContentionHttpError(error, "POST", { outcomeUnknown: false });
  if (contention) return contention;
  if (error instanceof SiteSessionPathError || error instanceof SiteDataUnsupportedError) {
    // Site frame requests are held to the SITE_OPERATIONS allowlist and the
    // agent's own SDK requests to its workspace; a route outside them (or Site
    // Data on a host without a published Site) does not exist for this
    // caller rather than being a server fault.
    return new HTTPException(404, { message: error.message, cause: error });
  }
  if (error instanceof SessionAuthorizationDeniedError) {
    return new HTTPException(404, {
      message: "session not found",
      cause: error,
    });
  }
  if (error instanceof SessionAuthorizationUnavailableError) {
    return new HTTPException(503, {
      message: "session authorization is unavailable",
      cause: error,
    });
  }
  if (error instanceof CodemodeCatalogNotReadyError) {
    return new ApiHttpError(409, {
      code: "conflict",
      message: error.message,
      retryable: true,
      outcomeUnknown: false,
      details: { code: error.code },
    });
  }
  if (error instanceof CodemodeCatalogStaleError) {
    return new ApiHttpError(409, {
      code: "conflict",
      message: error.message,
      retryable: true,
      outcomeUnknown: false,
      details: { code: error.code },
    });
  }
  if (error instanceof CodemodeAuthorityError) {
    return new ApiHttpError(error.reason === "invalid_grant" ? 403 : 409, {
      code: error.reason === "invalid_grant" ? "forbidden" : "conflict",
      message: error.message,
      retryable: false,
      outcomeUnknown: false,
      details: { code: error.code },
    });
  }
  if (error instanceof CodemodeOperationNotExecutableError) {
    return new HTTPException(409, { message: error.message, cause: error });
  }
  if (error instanceof CodemodeOperationConflictError) {
    return new HTTPException(409, { message: error.message, cause: error });
  }
  if (error instanceof CodemodeToolNotInCatalogError) {
    return new HTTPException(404, { message: error.message, cause: error });
  }
  if (error instanceof CodemodeToolApprovalRequiredError) {
    return new HTTPException(409, { message: error.message, cause: error });
  }
  if (error instanceof CodemodePayloadTooLargeError) {
    return new HTTPException(413, { message: error.message, cause: error });
  }
  if (error instanceof CodemodeOperationLimitError) {
    return new HTTPException(429, { message: error.message, cause: error });
  }
  return error instanceof HTTPException
    ? error
    : new HTTPException(500, {
        message: "Codemode request failed",
        cause: error,
      });
}

function clientAnalyticsConfig(settings: AppDependencies["settings"]) {
  if (!settings.analyticsEnabled) {
    return { consentRequired: true, providers: {} };
  }
  return {
    consentRequired: settings.analyticsConsentRequired,
    providers: {
      ...(settings.analyticsReoClientId
        ? { reo: { clientId: settings.analyticsReoClientId } }
        : {}),
      ...(settings.analyticsPosthogProjectKey && settings.analyticsPosthogHost
        ? {
            posthog: {
              projectKey: settings.analyticsPosthogProjectKey,
              host: settings.analyticsPosthogHost,
            },
          }
        : {}),
      ...(settings.analyticsGa4MeasurementId
        ? { ga4: { measurementId: settings.analyticsGa4MeasurementId } }
        : {}),
    },
  };
}

function clientLegalConfig(settings: AppDependencies["settings"]) {
  return {
    ...(settings.legalPrivacyPolicyUrl ? { privacyPolicyUrl: settings.legalPrivacyPolicyUrl } : {}),
    ...(settings.legalTermsOfServiceUrl
      ? { termsOfServiceUrl: settings.legalTermsOfServiceUrl }
      : {}),
  };
}

function structuredServicesHint(backend: string): {
  fileSystem: boolean;
  git: boolean;
  terminalEvents: boolean;
} {
  const hasBox = backend !== "none";
  return { fileSystem: hasBox, git: hasBox, terminalEvents: hasBox };
}

export function httpStatusForError(error: unknown): number {
  if (error instanceof ConnectAttemptConflictError) return 409;
  if (error instanceof ConnectAttemptNotFoundError) return 404;
  if (workspaceControlBusyHttpError(error)) {
    return 503;
  }
  if (isRequestBodyValidationError(error)) {
    return 400;
  }
  if (error instanceof HTTPException) {
    return error.status;
  }
  if (error instanceof McpPayloadTooLargeError) {
    return 413;
  }
  return 500;
}

export function errorCodeForStatus(status: number): ErrorCode {
  if (status === 401) return "unauthenticated";
  if (status === 402) return "payment_required";
  if (status === 403) return "forbidden";
  if (status === 404 || status === 405) return "not_found";
  if (status === 409) return "conflict";
  if (status === 410) return "gone";
  if (status === 413 || status === 422 || status === 400) return "validation_failed";
  if (status === 429) return "limit_exceeded";
  if (status === 502 || status === 503 || status === 504) return "upstream_unavailable";
  return "internal_error";
}

function retryableHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function publicErrorMessage(error: unknown, status: number): string {
  if (error instanceof ConnectAttemptConflictError)
    return "Connection setup changed or is still in progress. Reload its current status before retrying.";
  if (error instanceof ConnectAttemptNotFoundError) return "Connection setup not found.";
  if (status === 502 || status === 503 || status === 504) {
    return "The workspace is temporarily unavailable — retry.";
  }
  if (status >= 500) {
    return "The workspace could not complete the request.";
  }
  if (error instanceof HTTPException) {
    return boundedPublicMessage(error.message) ?? "Request failed.";
  }
  if (error instanceof McpPayloadTooLargeError) {
    return "Request payload is too large.";
  }
  return "Request failed.";
}

function boundedPublicMessage(value: string): string | null {
  const normalized = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!normalized) return null;
  const bytes = new TextEncoder().encode(normalized);
  if (bytes.byteLength <= API_PUBLIC_ERROR_MESSAGE_MAX_BYTES) return normalized;
  return new TextDecoder().decode(bytes.slice(0, API_PUBLIC_ERROR_MESSAGE_MAX_BYTES)).trim();
}

function boundedCorrelationId(value: string | undefined): string | null {
  if (!value || value.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(value)) return null;
  return value;
}

type ReadinessCheck = () => Promise<void> | void;
// `temporal` is absent only in Postgres-only mode, `orchestrator` present only
// when the Postgres orchestrator runs: default-mode output is unchanged.
type ReadinessChecks = Record<"db" | "nats", ReadinessCheck> &
  Partial<Record<"temporal" | "orchestrator", ReadinessCheck>>;
type ReadinessCheckResult = { ok: boolean; error?: string };

/**
 * The catalog is the same for every probe until it changes: a pass stands as
 * long as the runtime posture's does, and a failure is never kept. Built once
 * per app; it reads `deps` only when a probe runs.
 */
function readinessCatalogCheck(deps: AppDependencies): () => Promise<void> {
  const check = passCachedReadinessCheck(
    () => resolveCatalogSettings(deps.readinessDb ?? deps.db, deps.settings),
    RUNTIME_DATABASE_READINESS_TTL_MS,
  );
  return async () => {
    await check();
  };
}

function readinessChecks(
  deps: AppDependencies,
  catalogReady: () => Promise<void>,
): ReadinessChecks {
  const configuredNatsCheck = deps.readinessChecks?.nats;
  // Probes read on their own pool when the host gives one (see
  // AppDependencies.readinessDb), never queued behind the requests they judge.
  const database = deps.readinessDb ?? deps.db;
  return {
    db: async () => {
      if (deps.readinessChecks?.db) {
        await deps.readinessChecks.db();
      } else {
        await database.execute(dbSql`select 1`);
      }
      await catalogReady();
    },
    nats: async () => {
      requireSessionEventDurableFanoutCapability(deps.bus);
      if (configuredNatsCheck) {
        await configuredNatsCheck();
      } else {
        if (deps.bus.isConnected && !deps.bus.isConnected()) {
          throw new Error("NATS is not connected");
        }
      }
    },
    ...readinessWorkflowChecks(deps),
  };
}

function readinessWorkflowChecks(
  deps: AppDependencies,
): Partial<Record<"temporal" | "orchestrator", ReadinessCheck>> {
  const client = deps.workflowClient;
  const unavailable = () => {
    throw new Error("Temporal readiness check unavailable");
  };
  if (!client.orchestratorCheck) {
    return { temporal: deps.readinessChecks?.temporal ?? client.check ?? unavailable };
  }
  // The Postgres orchestrator runs: report it on its own, and Temporal only
  // when this process uses Temporal.
  const temporal = deps.readinessChecks?.temporal ?? client.temporalCheck;
  return {
    ...(temporal ? { temporal } : {}),
    orchestrator: client.orchestratorCheck,
  };
}

/**
 * A readiness check whose pass stands for `ttlMs` from when it started.
 * A failure is never kept: every probe after one runs the check again.
 * Concurrent probes share one run, so a slow answer can't pile up reads.
 */
export function passCachedReadinessCheck(
  check: () => Promise<unknown>,
  ttlMs: number,
  now: () => number = Date.now,
): () => Promise<void> {
  let passedAt: number | undefined;
  let inFlight: Promise<void> | undefined;
  return () => {
    const startedAt = now();
    if (passedAt !== undefined && startedAt >= passedAt && startedAt - passedAt < ttlMs) {
      return Promise.resolve();
    }
    if (inFlight) return inFlight;
    passedAt = undefined;
    inFlight = Promise.resolve()
      .then(check)
      .then(() => {
        passedAt = startedAt;
      })
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };
}

async function runReadinessChecks<const Checks extends Readonly<Record<string, ReadinessCheck>>>(
  checks: Checks,
  timeoutMs: number,
): Promise<{
  ok: boolean;
  checks: { [Name in keyof Checks]: ReadinessCheckResult };
}> {
  const entries = await Promise.all(
    (Object.entries(checks) as Array<[keyof Checks, ReadinessCheck]>).map(async ([name, check]) => {
      try {
        await withTimeout(Promise.resolve().then(check), timeoutMs);
        return [name, { ok: true }] as const;
      } catch {
        return [
          name,
          {
            ok: false,
            error: "dependency_unavailable",
          },
        ] as const;
      }
    }),
  );
  const result = Object.fromEntries(entries) as {
    [Name in keyof Checks]: ReadinessCheckResult;
  };
  return {
    ok: Object.values(result).every((check) => check.ok),
    checks: result,
  };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`readiness check timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

const routeLabelPatterns: Array<{
  pattern: RegExp;
  label: string | ((match: RegExpMatchArray) => string);
}> = [
  {
    pattern: /^\/\.well-known\/oauth-authorization-server(?:\/.*)?$/,
    label: "/.well-known/oauth-authorization-server",
  },
  {
    pattern:
      /^\/\.well-known\/oauth-protected-resource\/v1\/workspaces\/[^/]+\/mcp(?:\/(docs|files))?$/,
    label: (match) =>
      `/.well-known/oauth-protected-resource/v1/workspaces/:workspaceId/mcp${match[1] ? `/${match[1]}` : ""}`,
  },
  {
    pattern: /^\/oauth\/(register|authorize|token)$/,
    label: (match) => `/oauth/${match[1]}`,
  },
  { pattern: /^\/healthz$/, label: "/healthz" },
  { pattern: /^\/readyz$/, label: "/readyz" },
  // Better Auth answers these behind one `/v1/auth/*` registration, so the
  // provider endpoints need an explicit closed set to stay distinguishable.
  {
    pattern:
      /^\/v1\/auth\/(sign-up\/email|sign-in\/email|sign-in\/social|sign-out|send-verification-email|verify-email|request-password-reset|reset-password|error|ok)$/,
    label: (match) => `/v1/auth/${match[1]}`,
  },
  { pattern: /^\/v1\/auth\/reset-password\/[^/]+$/, label: "/v1/auth/reset-password/:token" },
  {
    pattern: /^\/v1\/auth\/callback\/([^/]+)$/,
    label: (match) =>
      match[1] === "google" || match[1] === "github"
        ? `/v1/auth/callback/${match[1]}`
        : "/v1/auth/callback/:providerId",
  },
  { pattern: /^\/traffic-readyz$/, label: "/traffic-readyz" },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/codex\/connect\/start$/,
    label: "/v1/workspaces/:workspaceId/codex/connect/start",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/codex\/connect\/poll$/,
    label: "/v1/workspaces/:workspaceId/codex/connect/poll",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/codex\/status$/,
    label: "/v1/workspaces/:workspaceId/codex/status",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/codex\/source$/,
    label: "/v1/workspaces/:workspaceId/codex/source",
  },
  {
    pattern: /^\/v1\/organizations\/[^/]+\/codex\/(accounts|settings)$/,
    label: (match) => `/v1/organizations/:organizationId/codex/${match[1]}`,
  },
  {
    pattern: /^\/v1\/organizations\/[^/]+\/codex\/connect\/(start|poll)$/,
    label: (match) => `/v1/organizations/:organizationId/codex/connect/${match[1]}`,
  },
  {
    pattern:
      /^\/v1\/organizations\/[^/]+\/codex\/accounts\/[^/]+(?:\/(activate|allocator|extra-credits))?$/,
    label: "/v1/organizations/:organizationId/codex/accounts/:accountId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/antigravity\/(accounts|connect\/(?:start|complete))$/,
    label: (match) => `/v1/workspaces/:workspaceId/antigravity/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/antigravity\/accounts\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/antigravity/accounts/:accountId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/supergrok\/connect\/(start|poll)$/,
    label: (match) => `/v1/workspaces/:workspaceId/supergrok/connect/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/supergrok\/(status|accounts|settings)$/,
    label: (match) => `/v1/workspaces/:workspaceId/supergrok/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/supergrok\/accounts\/[^/]+\/(activate|allocator)$/,
    label: (match) => `/v1/workspaces/:workspaceId/supergrok/accounts/:accountId/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/supergrok\/accounts\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/supergrok/accounts/:accountId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/codex\/usage$/,
    label: "/v1/workspaces/:workspaceId/codex/usage",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/codex$/,
    label: "/v1/workspaces/:workspaceId/codex",
  },
  { pattern: /^\/metrics$/, label: "/metrics" },
  { pattern: /^\/v1\/config\/client$/, label: "/v1/config/client" },
  { pattern: /^\/v1\/config\/content-security$/, label: "/v1/config/content-security" },
  { pattern: /^\/v1\/image-proxy$/, label: "/v1/image-proxy" },
  { pattern: /^\/v1\/client-errors$/, label: "/v1/client-errors" },
  { pattern: /^\/v1\/analytics-consent$/, label: "/v1/analytics-consent" },
  { pattern: /^\/v1\/billing$/, label: "/v1/billing" },
  { pattern: /^\/v1\/billing\/checkout$/, label: "/v1/billing/checkout" },
  { pattern: /^\/v1\/billing\/usage$/, label: "/v1/billing/usage" },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/insights$/,
    label: "/v1/workspaces/:workspaceId/insights",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/insights\/usage$/,
    label: "/v1/workspaces/:workspaceId/insights/usage",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/insights\/calls$/,
    label: "/v1/workspaces/:workspaceId/insights/calls",
  },
  {
    pattern: /^\/v1\/organizations\/[^/]+\/insights\/usage$/,
    label: "/v1/organizations/:accountId/insights/usage",
  },
  {
    pattern: /^\/v1\/organizations\/[^/]+\/insights\/calls$/,
    label: "/v1/organizations/:accountId/insights/calls",
  },
  {
    pattern: /^\/v1\/billing\/entitlements$/,
    label: "/v1/billing/entitlements",
  },
  { pattern: /^\/v1\/webhooks\/stripe$/, label: "/v1/webhooks/stripe" },
  { pattern: /^\/v1\/webhooks\/events\/[^/]+$/, label: "/v1/webhooks/events/:routeId" },
  { pattern: /^\/v1\/webhooks\/github$/, label: "/v1/webhooks/github" },
  {
    pattern: /^\/v1\/webhooks\/apps\/[^/]+\/[^/]+$/,
    label: "/v1/webhooks/apps/:workspaceId/:webhookId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/mcp$/,
    label: "/v1/workspaces/:workspaceId/mcp",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/mcp\/docs$/,
    label: "/v1/workspaces/:workspaceId/mcp/docs",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/mcp\/files$/,
    label: "/v1/workspaces/:workspaceId/mcp/files",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/tools\/catalog$/,
    label: "/v1/workspaces/:workspaceId/tools/catalog",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/tools\/(resolve|invoke|target-approvals|manifest|readiness|site-consent|site-allowances\/reset)$/,
    label: (match) => `/v1/workspaces/:workspaceId/tools/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/tools\/calls$/,
    label: "/v1/workspaces/:workspaceId/tools/calls",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/tools\/approvals$/,
    label: "/v1/workspaces/:workspaceId/tools/approvals",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/tools\/declarations$/,
    label: "/v1/workspaces/:workspaceId/tools/declarations",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/default-rig$/,
    label: "/v1/workspaces/:workspaceId/default-rig",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions$/,
    label: "/v1/workspaces/:workspaceId/sessions",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/session-imports$/,
    label: "/v1/workspaces/:workspaceId/session-imports",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/session-imports\/[^/]+\/events$/,
    label: "/v1/workspaces/:workspaceId/session-imports/:importId/events",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/session-message-search$/,
    label: "/v1/workspaces/:workspaceId/session-message-search",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/control-events\/stream$/,
    label: "/v1/workspaces/:workspaceId/control-events/stream",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/live-events\/stream$/,
    label: "/v1/workspaces/:workspaceId/live-events/stream",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/interaction-events\/stream$/,
    label: "/v1/workspaces/:workspaceId/interaction-events/stream",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/attached-browsers\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/attached-browsers/:deviceId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/attached-browsers$/,
    label: "/v1/workspaces/:workspaceId/attached-browsers",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-identities\/[^/]+\/revisions$/,
    label: "/v1/workspaces/:workspaceId/browser-identities/:identityId/revisions",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-identities\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/browser-identities/:identityId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-identities$/,
    label: "/v1/workspaces/:workspaceId/browser-identities",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/downloads\/[^/]+\/save$/,
    label:
      "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/downloads/:downloadId/save",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/downloads\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/downloads/:downloadId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/downloads$/,
    label: "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/downloads",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/auth-runs\/[^/]+\/external-auth\/interactive$/,
    label:
      "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/auth-runs/:authRunId/external-auth/interactive",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/auth-runs\/[^/]+\/(external-auth|report|verify)$/,
    label: (match) =>
      `/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/auth-runs/:authRunId/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/auth-runs\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/auth-runs/:authRunId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/auth-runs$/,
    label: "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/auth-runs",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/targets\/[^/]+\/(diagnostics|observation|select)$/,
    label: (match) =>
      `/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/targets/:targetId/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/targets\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/targets/:targetId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/operations\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/operations/:operationId",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+\/(actions|attachments|clipboard|end|heartbeat|resume|revisions|suspend|targets)$/,
    label: (match) => `/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-sessions\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/browser-sessions$/,
    label: "/v1/workspaces/:workspaceId/browser-sessions",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/computer-sessions\/[^/]+\/targets\/[^/]+\/observation$/,
    label:
      "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/targets/:targetId/observation",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/computer-sessions\/[^/]+\/targets\/[^/]+\/screenshot$/,
    label:
      "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/targets/:targetId/screenshot",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/computer-sessions\/[^/]+\/operations\/[^/]+$/,
    label:
      "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/operations/:operationId",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/computer-sessions\/[^/]+\/(actions|native-calls|attachments|clipboard|end|heartbeat|targets)$/,
    label: (match) =>
      `/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/computer-sessions\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/computer-sessions/:computerSessionId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/computer-sessions$/,
    label: "/v1/workspaces/:workspaceId/computer-sessions",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/network-routes\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/network-routes/:networkRouteId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/network-routes$/,
    label: "/v1/workspaces/:workspaceId/network-routes",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/site-auth-connections\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/site-auth-connections/:siteAuthConnectionId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/site-auth-connections$/,
    label: "/v1/workspaces/:workspaceId/site-auth-connections",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/auth-runs\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/auth-runs/:authRunId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/auth-runs$/,
    label: "/v1/workspaces/:workspaceId/auth-runs",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/interaction-interventions\/[^/]+\/resolve$/,
    label: "/v1/workspaces/:workspaceId/interaction-interventions/:interventionId/resolve",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/interaction-interventions\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/interaction-interventions/:interventionId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/interaction-interventions$/,
    label: "/v1/workspaces/:workspaceId/interaction-interventions",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/control-events$/,
    label: "/v1/workspaces/:workspaceId/control-events",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/inference-control$/,
    label: "/v1/workspaces/:workspaceId/inference-control",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/pause-timer$/,
    label: "/v1/workspaces/:workspaceId/pause-timer",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/fs\/(list|list-batch|read|write|delete|move|mkdir)$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/fs/:operation",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/git\/(status|diff|read-batch|log|show)$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/git/:operation",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/terminal\/(exec|pty)$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/terminal/:operation",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/terminal\/pty\/(write|resize|close)$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/terminal/pty/:action",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/events\/stream$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/events/stream",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/(visibility|forks|model-settings)$/,
    label: (match) => `/v1/workspaces/:workspaceId/sessions/:id/${match[1]}`,
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/lineage$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/lineage",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/events$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/events",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/turns$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/turns",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/queue\/[^/]+\/(move|edit|steer|delete)$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/queue/:turnId/:action",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/queue$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/queue",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/composer-draft\/submit$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/composer-draft/submit",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/composer-draft$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/composer-draft",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/(control|steer)$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/:controlAction",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/stream-capabilities$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/stream-capabilities",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/viewers\/[^/]+\/heartbeat$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/viewers/:viewerId/heartbeat",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/viewers\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/viewers/:viewerId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/viewers$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/viewers",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+\/goal$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id/goal",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/sessions\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/sessions/:id",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/files\/uploads$/,
    label: "/v1/workspaces/:workspaceId/files/uploads",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/files\/uploads\/[^/]+\/complete$/,
    label: "/v1/workspaces/:workspaceId/files/uploads/:id/complete",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/files\/[^/]+\/download-url$/,
    label: "/v1/workspaces/:workspaceId/files/:id/download-url",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/files\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/files/:id",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/artifacts\/[^/]+\/content$/,
    label: "/v1/workspaces/:workspaceId/artifacts/:id/content",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/artifacts\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/artifacts/:id",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/api-keys$/,
    label: "/v1/workspaces/:workspaceId/api-keys",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/api-keys\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/api-keys/:id",
  },
  {
    pattern: /^\/v1\/organizations\/[^/]+\/api-keys$/,
    label: "/v1/organizations/:organizationId/api-keys",
  },
  {
    pattern: /^\/v1\/organizations\/[^/]+\/api-keys\/[^/]+$/,
    label: "/v1/organizations/:organizationId/api-keys/:id",
  },
  {
    pattern: /^\/v1\/workspaces\/external$/,
    label: "/v1/workspaces/external",
  },
  {
    pattern: /^\/v1\/workspaces\/external\/[^/]+\/[^/]+\/session-imports$/,
    label: "/v1/workspaces/external/:source/:externalId/session-imports",
  },
  {
    pattern: /^\/v1\/workspaces\/external\/[^/]+\/[^/]+\/session-imports\/[^/]+\/events$/,
    label: "/v1/workspaces/external/:source/:externalId/session-imports/:importId/events",
  },
  {
    pattern: /^\/v1\/workspaces\/external\/[^/]+\/[^/]+\/allowance\/grants$/,
    label: "/v1/workspaces/external/:source/:externalId/allowance/grants",
  },
  {
    pattern: /^\/v1\/workspaces\/external\/[^/]+\/[^/]+\/allowance$/,
    label: "/v1/workspaces/external/:source/:externalId/allowance",
  },
  {
    pattern: /^\/v1\/workspaces\/external\/[^/]+\/[^/]+\/allowance\/state$/,
    label: "/v1/workspaces/external/:source/:externalId/allowance/state",
  },
  {
    pattern: /^\/v1\/workspaces\/external\/[^/]+\/[^/]+\/usage\/me$/,
    label: "/v1/workspaces/external/:source/:externalId/usage/me",
  },
  {
    pattern: /^\/v1\/workspaces\/external\/[^/]+\/[^/]+\/usage$/,
    label: "/v1/workspaces/external/:source/:externalId/usage",
  },
  {
    pattern:
      /^\/v1\/workspaces\/external\/[^/]+\/[^/]+\/members\/external\/[^/]+\/[^/]+\/allowance$/,
    label:
      "/v1/workspaces/external/:source/:externalId/members/external/:memberSource/:memberExternalId/allowance",
  },
  {
    pattern: /^\/v1\/workspaces\/external\/[^/]+\/[^/]+\/members\/[^/]+\/allowance$/,
    label: "/v1/workspaces/external/:source/:externalId/members/:subjectId/allowance",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/allowance\/grants$/,
    label: "/v1/workspaces/:workspaceId/allowance/grants",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/allowance$/,
    label: "/v1/workspaces/:workspaceId/allowance",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/allowance\/state$/,
    label: "/v1/workspaces/:workspaceId/allowance/state",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/usage\/me$/,
    label: "/v1/workspaces/:workspaceId/usage/me",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/usage$/,
    label: "/v1/workspaces/:workspaceId/usage",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/members\/external\/[^/]+\/[^/]+\/allowance$/,
    label: "/v1/workspaces/:workspaceId/members/external/:source/:externalId/allowance",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/members\/[^/]+\/allowance$/,
    label: "/v1/workspaces/:workspaceId/members/:subjectId/allowance",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/scheduled-tasks$/,
    label: "/v1/workspaces/:workspaceId/scheduled-tasks",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/scheduled-tasks\/[^/]+\/pause$/,
    label: "/v1/workspaces/:workspaceId/scheduled-tasks/:id/pause",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/scheduled-tasks\/[^/]+\/resume$/,
    label: "/v1/workspaces/:workspaceId/scheduled-tasks/:id/resume",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/scheduled-tasks\/[^/]+\/trigger$/,
    label: "/v1/workspaces/:workspaceId/scheduled-tasks/:id/trigger",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/scheduled-tasks\/[^/]+\/runs$/,
    label: "/v1/workspaces/:workspaceId/scheduled-tasks/:id/runs",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/scheduled-tasks\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/scheduled-tasks/:id",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/document-bases$/,
    label: "/v1/workspaces/:workspaceId/document-bases",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/document-bases\/[^/]+\/documents\/[^/]+\/reindex$/,
    label: "/v1/workspaces/:workspaceId/document-bases/:id/documents/:documentId/reindex",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/document-bases\/[^/]+\/documents\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/document-bases/:id/documents/:documentId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/document-bases\/[^/]+\/documents$/,
    label: "/v1/workspaces/:workspaceId/document-bases/:id/documents",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/document-bases\/[^/]+\/search$/,
    label: "/v1/workspaces/:workspaceId/document-bases/:id/search",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/document-bases\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/document-bases/:id",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/knowledge\/search$/,
    label: "/v1/workspaces/:workspaceId/knowledge/search",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/knowledge\/memories\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/knowledge/memories/:id",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/knowledge\/memories$/,
    label: "/v1/workspaces/:workspaceId/knowledge/memories",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/app$/,
    label: "/v1/workspaces/:workspaceId/github/app",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/action-policies$/,
    label: "/v1/workspaces/:workspaceId/github/action-policies",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/repositories$/,
    label: "/v1/workspaces/:workspaceId/github/repositories",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/repositories\/sync$/,
    label: "/v1/workspaces/:workspaceId/github/repositories/sync",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/connect$/,
    label: "/v1/workspaces/:workspaceId/github/connect",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/installations\/select$/,
    label: "/v1/workspaces/:workspaceId/github/installations/select",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/installations\/[^/]+\/configure$/,
    label: "/v1/workspaces/:workspaceId/github/installations/:installationId/configure",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/installations$/,
    label: "/v1/workspaces/:workspaceId/github/installations",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/installations\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/github/installations/:installationId",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/github\/app-manifest$/,
    label: "/v1/workspaces/:workspaceId/github/app-manifest",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/capabilities$/,
    label: "/v1/workspaces/:workspaceId/capabilities",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/capabilities\/discovery\/mcp-registry$/,
    label: "/v1/workspaces/:workspaceId/capabilities/discovery/mcp-registry",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/capabilities\/[^/]+\/enable$/,
    label: "/v1/workspaces/:workspaceId/capabilities/:id/enable",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/capabilities\/[^/]+\/disable$/,
    label: "/v1/workspaces/:workspaceId/capabilities/:id/disable",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/integrations\/preview$/,
    label: "/v1/workspaces/:workspaceId/integrations/preview",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/integrations\/install$/,
    label: "/v1/workspaces/:workspaceId/integrations/install",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/integrations\/definitions$/,
    label: "/v1/workspaces/:workspaceId/integrations/definitions",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/integrations\/[^/]+\/instances\/[^/]+\/uninstall-preview$/,
    label:
      "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/uninstall-preview",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/integrations\/[^/]+\/instances\/[^/]+\/facets\/[^/]+\/browse$/,
    label:
      "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey/browse",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/integrations\/[^/]+\/instances\/[^/]+\/facets\/[^/]+\/source$/,
    label:
      "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey/source",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/integrations\/[^/]+\/instances\/[^/]+\/facets\/[^/]+\/pause$/,
    label:
      "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey/pause",
  },
  {
    pattern:
      /^\/v1\/workspaces\/[^/]+\/integrations\/[^/]+\/instances\/[^/]+\/facets\/[^/]+\/resume$/,
    label:
      "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey/resume",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/integrations\/[^/]+\/instances\/[^/]+\/facets\/[^/]+$/,
    label:
      "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets/:facetKey",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/integrations\/[^/]+\/instances\/[^/]+\/facets$/,
    label: "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey/facets",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/integrations\/[^/]+\/instances\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/integrations/:capabilityId/instances/:instanceKey",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/integrations$/,
    label: "/v1/workspaces/:workspaceId/integrations",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/skills\/preview$/,
    label: "/v1/workspaces/:workspaceId/skills/preview",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/skills\/install$/,
    label: "/v1/workspaces/:workspaceId/skills/install",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/skills\/[^/]+\/uninstall-preview$/,
    label: "/v1/workspaces/:workspaceId/skills/:id/uninstall-preview",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/skills\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/skills/:id",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/plugins\/preview$/,
    label: "/v1/workspaces/:workspaceId/plugins/preview",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/plugins$/,
    label: "/v1/workspaces/:workspaceId/plugins",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/plugins\/install$/,
    label: "/v1/workspaces/:workspaceId/plugins/install",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/plugins\/[^/]+\/uninstall-preview$/,
    label: "/v1/workspaces/:workspaceId/plugins/:pluginKey/uninstall-preview",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/plugins\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/plugins/:pluginKey",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/social\/connections$/,
    label: "/v1/workspaces/:workspaceId/social/connections",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/social\/posts$/,
    label: "/v1/workspaces/:workspaceId/social/posts",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/attention-counts$/,
    label: "/v1/workspaces/:workspaceId/attention-counts",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections$/,
    label: "/v1/workspaces/:workspaceId/connections",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/oauth\/start$/,
    label: "/v1/workspaces/:workspaceId/connections/oauth/start",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/github$/,
    label: "/v1/workspaces/:workspaceId/connections/github",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/github\/oauth\/start$/,
    label: "/v1/workspaces/:workspaceId/connections/github/oauth/start",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/[^/]+\/github\/reconnect$/,
    label: "/v1/workspaces/:workspaceId/connections/:connectionId/github/reconnect",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/[^/]+\/github\/repositories\/verify$/,
    label: "/v1/workspaces/:workspaceId/connections/:connectionId/github/repositories/verify",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/[^/]+\/github\/repositories$/,
    label: "/v1/workspaces/:workspaceId/connections/:connectionId/github/repositories",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/integrations\/oauth\/start$/,
    label: "/v1/workspaces/:workspaceId/integrations/oauth/start",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/slack-bot\/install$/,
    label: "/v1/workspaces/:workspaceId/connections/slack-bot/install",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/fiken\/install$/,
    label: "/v1/workspaces/:workspaceId/connections/fiken/install",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/fiken\/oauth\/start$/,
    label: "/v1/workspaces/:workspaceId/connections/fiken/oauth/start",
  },
  {
    pattern: /^\/v1\/integrations\/fiken\/callback$/,
    label: "/v1/integrations/fiken/callback",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/connections\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId/connections/:connectionId",
  },
  {
    pattern: /^\/v1\/git\/personal\/[^/]+\/info\/refs$/,
    label: "/v1/git/personal/:routeId/info/refs",
  },
  {
    pattern: /^\/v1\/git\/personal\/[^/]+\/git-upload-pack$/,
    label: "/v1/git/personal/:routeId/git-upload-pack",
  },
  {
    pattern: /^\/v1\/git\/personal\/[^/]+\/git-receive-pack$/,
    label: "/v1/git/personal/:routeId/git-receive-pack",
  },
  { pattern: /^\/v1\/catalog-assets\/.+$/, label: "/v1/catalog-assets/*" },
  { pattern: /^\/v1\/app-assets\/.+$/, label: "/v1/app-assets/*" },
  {
    pattern: /^\/v1\/public\/session-avatars\/[^/]+$/,
    label: "/v1/public/session-avatars/:file",
  },
  {
    pattern: /^\/v1\/integrations\/oauth\/callback$/,
    label: "/v1/integrations/oauth/callback",
  },
  { pattern: /^\/v1\/integrations\/nango\/connect$/, label: "/v1/integrations/nango/connect" },
  {
    pattern: /^\/v1\/integrations\/nango\/connect\/complete$/,
    label: "/v1/integrations/nango/connect/complete",
  },
  { pattern: /^\/v1\/integrations\/nango\/webhook$/, label: "/v1/integrations/nango/webhook" },
  { pattern: /^\/v1\/billing\/integration-usage$/, label: "/v1/billing/integration-usage" },
  {
    pattern: /^\/v1\/integrations\/provider-oauth\/callback$/,
    label: "/v1/integrations/provider-oauth/callback",
  },
  {
    pattern: /^\/v1\/integrations\/github-personal\/oauth\/callback$/,
    label: "/v1/integrations/github-personal/oauth/callback",
  },
  {
    pattern: /^\/v1\/integrations\/oauth\/client-metadata\.json$/,
    label: "/v1/integrations/oauth/client-metadata.json",
  },
  {
    pattern: /^\/v1\/integrations\/slack\/callback$/,
    label: "/v1/integrations/slack/callback",
  },
  {
    pattern: /^\/v1\/social\/oauth\/callback$/,
    label: "/v1/social/oauth/callback",
  },
  {
    pattern: /^\/v1\/enrollments\/device\/start$/,
    label: "/v1/enrollments/device/start",
  },
  {
    pattern: /^\/v1\/enrollments\/device\/poll$/,
    label: "/v1/enrollments/device/poll",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/enrollments\/device\/approve$/,
    label: "/v1/workspaces/:workspaceId/enrollments/device/approve",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/enrollments\/[^/]+\/revoke$/,
    label: "/v1/workspaces/:workspaceId/enrollments/:id/revoke",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/enrollments$/,
    label: "/v1/workspaces/:workspaceId/enrollments",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/machines\/[^/]+\/metrics\/series$/,
    label: "/v1/workspaces/:workspaceId/machines/:enrollmentId/metrics/series",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/machines\/[^/]+\/operation-policy$/,
    label: "/v1/workspaces/:workspaceId/machines/:enrollmentId/operation-policy",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/machines\/[^/]+\/update$/,
    label: "/v1/workspaces/:workspaceId/machines/:enrollmentId/update",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/machines\/[^/]+\/screen-control$/,
    label: "/v1/workspaces/:workspaceId/machines/:enrollmentId/screen-control",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/machines\/[^/]+\/privacy-settings$/,
    label: "/v1/workspaces/:workspaceId/machines/:enrollmentId/privacy-settings",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/machines\/[^/]+\/audience\/preview$/,
    label: "/v1/workspaces/:workspaceId/machines/:enrollmentId/audience/preview",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/machines\/[^/]+\/audience$/,
    label: "/v1/workspaces/:workspaceId/machines/:enrollmentId/audience",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/machines\/[^/]+\/reach$/,
    label: "/v1/workspaces/:workspaceId/machines/:enrollmentId/reach",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+\/machines$/,
    label: "/v1/workspaces/:workspaceId/machines",
  },
  {
    pattern: /^\/v1\/github\/app-manifest\/callback$/,
    label: "/v1/github/app-manifest/callback",
  },
  { pattern: /^\/v1\/github\/setup$/, label: "/v1/github/setup" },
  {
    pattern: /^\/v1\/github\/install\/callback$/,
    label: "/v1/github/install/callback",
  },
  {
    pattern: /^\/v1\/github\/oauth\/callback$/,
    label: "/v1/github/oauth/callback",
  },
  {
    pattern: /^\/v1\/workspaces\/[^/]+$/,
    label: "/v1/workspaces/:workspaceId",
  },
];

/**
 * Bounded route label for metrics, spans, and request logs. Explicit patterns
 * keep established label spellings stable; any other request answered by a
 * registered handler uses that handler's code-owned path template (see
 * `registeredHandlerRoutePath`). Only unregistered paths fall into `unknown`.
 */
export function routeLabel(pathname: string, registeredRoutePath?: string | null): string {
  if (/^\/v1\/workspaces\/[^/]+\/transcriptions$/.test(pathname))
    return "/v1/workspaces/:workspaceId/transcriptions";
  for (const candidate of routeLabelPatterns) {
    const match = pathname.match(candidate.pattern);
    if (match) {
      return typeof candidate.label === "string" ? candidate.label : candidate.label(match);
    }
  }
  const registered = boundedRegisteredRouteLabel(registeredRoutePath);
  if (registered) return registered;
  return pathname.startsWith("/v1/") ? "/v1/unknown" : "/unknown";
}

/**
 * API contract revisions no longer admitted from ANY caller, including bearer
 * integrations that would otherwise be accepted across revisions. Add a
 * revision here only for a truly breaking wire change (which also requires a
 * major release-train change); ordinary revision bumps stay additive.
 */
export const REFUSED_API_CONTRACT_REVISIONS: ReadonlySet<string> = new Set<string>([]);

const BEARER_AUTHORIZATION = /^bearer\s+\S/i;

/**
 * The rollout fence for state-changing product calls.
 *
 * The exact-revision check exists to stop a stale first-party browser tab
 * (cookie session, or unauthenticated local mode) from writing with an old
 * request shape after a deployment; it answers 409 so the page reloads onto
 * the matching bundle. That tab never sends `Authorization`, so this is not a
 * header a stale bundle can choose to bypass it with.
 *
 * Bearer-authenticated callers (organization/workspace API keys, delegated
 * tokens, the deployment key sent as a bearer) are integrations pinned to an
 * SDK version: reloading cannot upgrade them, and the API is additive within a
 * major release train. They are admitted with an older revision or with no
 * revision claim at all. Only a revision listed in
 * `REFUSED_API_CONTRACT_REVISIONS` is refused for them.
 *
 * This is a compatibility fence, not an authorization boundary: every route
 * still authenticates and authorizes the request independently.
 */
export function apiContractAdmission(
  input: {
    method: string;
    pathname: string;
    authorization: string | undefined;
    claimedRevision: string | undefined;
  },
  refusedRevisions: ReadonlySet<string> = REFUSED_API_CONTRACT_REVISIONS,
): "admit" | "reject" {
  if (!isApiContractProtectedMutation(input.method, input.pathname)) return "admit";
  if (input.claimedRevision === OPENGENI_API_CONTRACT_REVISION) return "admit";
  if (input.claimedRevision !== undefined && refusedRevisions.has(input.claimedRevision)) {
    return "reject";
  }
  return input.authorization !== undefined && BEARER_AUTHORIZATION.test(input.authorization)
    ? "admit"
    : "reject";
}

/**
 * State-changing Opengeni HTTP calls must never cross an incompatible rollout
 * boundary. Standard third-party protocols and externally initiated callbacks
 * are intentionally outside this product API contract.
 */
export function isApiContractProtectedMutation(method: string, pathname: string): boolean {
  if (!new Set(["POST", "PUT", "PATCH", "DELETE"]).has(method.toUpperCase())) {
    return false;
  }
  if (!pathname.startsWith("/v1/")) {
    return false;
  }
  if (
    pathname === "/v1/auth/organization-onboarding" ||
    pathname === "/v1/auth/organization-onboarding/use-case" ||
    pathname === "/v1/auth/organization-setup"
  ) {
    return true;
  }
  if (
    pathname.startsWith("/v1/auth/") ||
    pathname.startsWith("/v1/webhooks/") ||
    pathname.startsWith("/v1/integrations/oauth/") ||
    isPersonalGitHubGitBrokerRequest(method, pathname) ||
    pathname === "/v1/integrations/teams/messages" ||
    pathname === "/v1/integrations/slack/events" ||
    pathname === "/v1/integrations/slack/commands" ||
    pathname === "/v1/integrations/slack/interactions" ||
    // Nango calls this itself and signs it with the webhook signing key.
    pathname === "/v1/integrations/nango/webhook" ||
    pathname.startsWith("/v1/github/") ||
    // A stale tab must still report the error that follows a rollout.
    pathname === CLIENT_ERRORS_PATH ||
    pathname === ANALYTICS_CONSENT_PATH ||
    pathname === "/v1/enrollments/device/start" ||
    pathname === "/v1/enrollments/device/poll" ||
    pathname === "/v1/enrollments/token/exchange" ||
    // The runner authenticates these with its install-key proof, not a
    // browser cookie or the product-client revision header.
    pathname === "/v1/enrollments/renew" ||
    pathname === "/v1/enrollments/remove" ||
    // The Site gateway's signed protocol carries its own signature version (v1).
    pathname.startsWith("/v1/site-runtime/")
  ) {
    return false;
  }
  const segments = pathname.split("/");
  return !segments.includes("mcp") && !segments.includes("codemode");
}

/** Published Sites deployment facts for the console; null while publishing is off. */
function clientSitesConfig(settings: Settings): ClientSitesConfig | null {
  const domain = configuredSitesDomain(settings);
  if (!domain) return null;
  return {
    domain,
    publicEnabled: settings.sitesPublicEnabled,
    publicAgentsEnabled: settings.sitesPublicAgentsEnabled,
    loginOnly: settings.sitesLoginOnly,
    forceNoindex: settings.sitesForceNoindex,
  };
}

/** Client-safe agent-configuration projection. */
export function clientAgentConfig(settings: Settings): ClientAgentConfig {
  const policy = agentConfigDeploymentPolicy(settings);
  // EU-only: capabilities whose routes here are all outside the EU. One the
  // server turned off keeps that reason; it isn't the region's doing.
  const regionRestricted: Partial<Record<(typeof AGENT_CAPABILITY_IDS)[number], boolean>> = {
    webSearch: inferenceFeatureRegionRestricted(settings, "web_search"),
    media:
      inferenceFeatureRegionRestricted(settings, "image_generation") &&
      inferenceFeatureRegionRestricted(settings, "video_generation"),
  };
  return {
    // Deprecated: agent configuration is always on. Kept for client compatibility.
    enabled: true,
    defaultForNewSessions: true,
    capabilities: AGENT_CAPABILITY_IDS.map((id) => {
      const reason = policy.unavailable[id];
      if (reason === undefined && regionRestricted[id]) {
        return {
          id,
          available: false,
          reason: REGION_RESTRICTED_MESSAGE,
          code: REGION_RESTRICTED,
        };
      }
      return reason === undefined ? { id, available: true } : { id, available: false, reason };
    }),
  };
}

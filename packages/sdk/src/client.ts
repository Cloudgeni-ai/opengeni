import { domException } from "./dom-compat";
import { version as sdkVersion } from "../package.json";
import type {
  AiProcessingConsentResponse,
  GrantAiProcessingConsentRequest,
  AppearanceResponse,
  UpdateAppearanceRequest,
  AccountDeletionPreview,
  StartAccountDeletionRequest,
  StartAccountDeletionResponse,
  DecisionQuestion,
  ModelDecisionRequest,
  ModelDecisionResponse,
  ModelEmbeddingRequest,
  ModelEmbeddingResponse,
} from "@opengeni/contracts";
import type { AppServerRun, AppServerStatus } from "@opengeni/contracts";
import type {
  AppPackageExportRequest,
  AppPackageExportResponse,
  AppPackageInstallRequest,
  AppPackageInstallResponse,
  AppPackageUpgradeRequest,
  AppPackageUpgradeResponse,
  AppPackageStatus,
  AppTemplate,
  ListAppTemplatesResponse,
  ListAppPackageStatusResponse,
} from "@opengeni/contracts";
import type {
  BillingAlertSettings,
  UpdateBillingAlertSettingsRequest,
  ListBillingCreditNotificationsResponse,
} from "@opengeni/contracts/billing-credit-notifications";
import type { BillingCreditDailySpend } from "@opengeni/contracts/billing-credit-spend";
import {
  copyObservedSessionSequence,
  recordObservedSessionSequence,
  SESSION_SEQUENCE_HEADER,
} from "./session-sequence";
import type {
  ComputerNativeCallRequest,
  ComputerNativeReceipt,
  McpElicitationContent,
  BrowserDownloadSaveProgress,
} from "@opengeni/contracts";
import { SESSION_EVENT_CONVERSATION_FILTER_HEADER } from "@opengeni/contracts/session-history";
import type {
  ConsoleApiKeyUsageResponse,
  ConsoleAuditEventListResponse,
  ConsoleRange,
  ConsoleSessionDetail,
  ConsoleSessionListResponse,
  ConsoleSettings,
  ConsoleSummary,
  ConsoleWorkspaceKind,
  ConsoleWorkspaceListResponse,
  UpdateConsoleSettingsRequest,
  UpdateConsoleWorkspaceRequest,
} from "@opengeni/contracts/console";
import {
  currentMessageTimeZone,
  normalizeMessageTimeZone,
} from "@opengeni/contracts/message-time-zone";
import type { WorkspaceBackgroundCommandListResponse } from "./types";
import type {
  EditableArtifactResource,
  UpdateEditableArtifactVisibilityRequest,
} from "./editable-artifact-resources";
import type {
  InsightsSiteUsageQuery,
  InsightsSiteUsageResponse,
} from "@opengeni/contracts/insights-usage";
import type {
  ClaudeSubscriptionAccountsResponse,
  ClaudeSubscriptionAccount,
  ClaudeSubscriptionOAuthStartRequest,
  ClaudeSubscriptionSetupTokenRequest,
  AutoConnectSupport,
  CheckMcpTrustedIssuerRequest,
  CheckMcpTrustedIssuerResponse,
  CheckOrganizationConnectorAutoConnectRequest,
  CreateMcpTrustedIssuerRequest,
  CreateOrganizationConnectorRequest,
  ListMcpTrustedIssuerEventsResponse,
  ListMcpTrustedIssuersResponse,
  McpTrustedIssuer,
  TestOrganizationConnectorAutoConnectResponse,
  UpdateMcpTrustedIssuerRequest,
  ListOrganizationConnectorsResponse,
  OrganizationApiIntegrationHere,
  OrganizationConnector,
  PreviewOrganizationApiIntegrationRequest,
  SetOrganizationApiIntegrationHereRequest,
  SubscriptionAccountSummary,
  SubscriptionPoolSettings,
  SubscriptionUsagePoolsResponse,
  UpdateOrganizationConnectorRequest,
} from "@opengeni/contracts";
import {
  insightsUsageQueryString,
  type WorkspaceInsightsUsageOptions,
  type OrganizationInsightsUsageOptions,
  type WorkspaceInsightsCallsOptions,
  type OrganizationInsightsCallsOptions,
  type InsightsCallsScope,
  type InsightsUsageResponse,
  type InsightsCallsResponse,
} from "./insights-usage";
import type {
  ArtifactCatalogKind,
  ArtifactCatalogListOptions,
  ArtifactCatalogListResponse,
  ArtifactLinkResolution,
  ArtifactPinResponse,
} from "./artifact-catalog";
import type { SidebarLayoutResponse, UpdateSidebarLayoutRequest } from "./sidebar-layout";
import type { ToolActionReview, ToolReviewDetailsPage } from "@opengeni/contracts";
import type {
  Agent,
  AgentChatsFilter,
  AgentListFilter,
  AgentResponse,
  AgentSlackAvailabilityResponse,
  AgentSlackChannelListResponse,
  AgentSlackIntroRequest,
  AgentSlackIntroResponse,
  AgentSummary,
  CreateAgentRequest,
  CreateAgentFromTemplateRequest,
  AgentTemplate,
  ListAgentTemplatesResponse,
  ActivateAgentSetupRequest,
  ActivateAgentSetupResponse,
  AgentSetup,
  AgentSetupResponse,
  UpdateAgentSetupRequest,
  SetupReadiness,
  SetupReadinessResponse,
  SetupConnectionRequest,
  SetupConnectionRequestResponse,
  AgentReadinessListResponse,
  ListAgentCloudIdentitiesResponse,
  DeleteAgentResponse,
  ListAgentChatsResponse,
  ListAgentRevisionsResponse,
  ListAgentSlackInstallsResponse,
  ListAgentsResponse,
  PutAgentSlackAvailabilityRequest,
  UpdateAgentRequest,
  AutomationTemplateResponse,
  BotTemplateResponse,
  CreateBotTemplateRequest,
  ListBotTemplatesResponse,
  UpdateBotTemplateRequest,
  WorkspaceBotTemplate,
  CreateSlackAgentRequest,
  SlackAgentChannelListResponse,
  SlackAgentIntroRequest,
  SlackAgentIntroResponse,
  SlackAgentListResponse,
  SlackAgentResponse,
  UpdateSlackAgentRequest,
  SlackAgentUpdatePreviewRequest,
  SlackAgentUpdatePreviewResponse,
  SlackAgentUpdateSettings,
  UpdateSlackAgentUpdateSettingsRequest,
  CreateAutomationTemplateRequest,
  CreateEventSourceRequest,
  CreateEventSourceResponse,
  EventDelivery,
  EventSource,
  EventTypeDescriptor,
  ListAutomationTemplatesResponse,
  ListEventDeliveriesResponse,
  ListInboundEventsResponse,
  ReadyEventSource,
  RotateEventSourceSecretResponse,
  SendTestEventRequest,
  SendTestEventResponse,
  UpdateAutomationTemplateRequest,
  UpdateEventSourceRequest,
  WorkspaceAutomationTemplate,
} from "@opengeni/contracts";
import type {
  AppSync,
  AppSyncCreateRequest,
  AppSyncListResponse,
  AppSyncOptInReview,
  AppSyncRunResponse,
  AppSyncStatusResponse,
  AppSyncSubscriptionResponse,
  AppSyncUpdateRequest,
} from "@opengeni/contracts";
import type {
  AppNotifyRequest,
  AppNotifyResponse,
  AppWebhookCreateRequest,
  AppWebhookListResponse,
  AppWebhookSaveResponse,
  AppWebhookUpdateRequest,
} from "@opengeni/contracts";
import type {
  SiteDataCollectionDefinitionRequest,
  SiteDataCollectionResponse,
  SiteDataDescribeResponse,
  SiteDataFileListResponse,
  SiteDataFileUrlResponse,
  SiteDataImportRequest,
  SiteDataImportResponse,
  SiteDataQueryRequest,
  SiteDataQueryResponse,
  SiteDataWriteRequest,
  SiteDataWriteResponse,
} from "@opengeni/contracts";
import type {
  SiteSqlDescribeResponse,
  SiteSqlExportFormat,
  SiteSqlImportRequest,
  SiteSqlImportResponse,
  SiteSqlInspectResponse,
  SiteSqlMigrateResponse,
  SiteSqlMigrationRequest,
  SiteSqlQueryDefinitionRequest,
  SiteSqlQueryResponse,
  SiteSqlResetResponse,
  SiteSqlRunRequest,
  SiteSqlRunResponse,
  SiteSqlSettingsRequest,
  SiteSqlStatementRequest,
} from "@opengeni/contracts";
import type {
  SiteAbuseReport,
  SiteAuthAuthorizeRequest,
  SiteAuthAuthorizeResponse,
  SiteHostnameAvailability,
  SiteLimitProfile,
  SitePlatformUsage,
  SitePublication,
  SitePublicationLink,
  SitePublishWarningFix,
  SiteTakedownRequest,
  UpsertSitePublicationRequest,
} from "@opengeni/contracts";
import type {
  SessionMessageSearchRequest,
  SessionMessageSearchResponse,
  SessionMessagePreview,
  SessionMessagePreviewReference,
} from "./session-message-search";
import type {
  KnowledgeOriginalFileDownload,
  AgentLearningContext,
  AgentLearningSettingsRecord,
  AgentLearningOverrideRecord,
  SaveAgentLearningSettingsRequest,
  KnowledgeEntryListRequest,
  KnowledgeEntryListResponse,
  KnowledgeReviewBatchListRequest,
  KnowledgeReviewBatchListResponse,
  KnowledgeEntryRecord,
  KnowledgeEntrySaveRequest,
  KnowledgeEntryWriteReceipt,
  KnowledgeEntryReach,
  KnowledgeEntryReachRecord,
  KnowledgeEntryReviewRequest,
  KnowledgeEntryBatchReviewRequest,
  KnowledgeEntryRestoreRequest,
  AgentInstructionReviewRequest,
  AgentInstructionReceipt,
  AgentInstructionReviewListResponse,
} from "./knowledge";
import type {
  AppBadgesResponse,
  DuplicateWorkspaceArtifactRequest,
  SiteOpenedResponse,
  SiteProjectResponse,
  SiteSidebarStateResponse,
  UpdateSiteProjectRequest,
  UpdateSiteSidebarStateRequest,
  RollbackWorkspaceArtifactRequest,
  SetWorkspaceArtifactStatusRequest,
  UpdateWorkspaceArtifactVisibilityRequest,
  UpdateWorkspaceArtifactVisibilityResponse,
  WorkspaceArtifactCurrentResponse,
  WorkspaceArtifactLiveTicketResponse,
  WorkspaceArtifactDetailResponse,
  WorkspaceArtifactListOptions,
  WorkspaceArtifactListResponse,
  WorkspaceArtifactMutationResponse,
} from "./workspace-artifacts";
import type { CreateFeedbackRequest, Feedback, FeedbackSubmissionResponse } from "./feedback";
import type {
  CreateWorkspaceWebhookRequest,
  CreateWorkspaceWebhookResponse,
  GetWorkspaceCredentialProviderResponse,
  ListWorkspaceWebhookDeliveriesResponse,
  ListWorkspaceWebhooksResponse,
  PutWorkspaceCredentialProviderRequest,
  PutWorkspaceCredentialProviderResponse,
  UpdateWorkspaceWebhookRequest,
  WorkspaceSandboxImages,
  WorkspaceWebhook,
  WorkspaceWebhookDelivery,
} from "./workspace-integrations";
import {
  OpenGeniApiContractMismatchError,
  OpenGeniApiError,
  OpenGeniSetupError,
  OpenGeniAllowanceExhaustedError,
  OpenGeniSessionUsageLimitReachedError,
  OpenGeniSessionUsageLimitUnsupportedError,
  allowanceExhaustedFields,
  rejectsStartModeField,
  sessionUsageLimitConfirmed,
  sessionUsageLimitNotConfirmed,
  sessionUsageLimitReachedFields,
  OpenGeniSecureContextRequiredError,
  OpenGeniSessionListCursorError,
} from "./errors";
import type { OpenGeniToolsFacade, OpenGeniToolTransport, OpenGeniWorkspaceTools } from "./tools";
import { vaultsApi, type VaultsApi } from "./vaults-api";
import {
  streamSessionEvents,
  type SessionEventStreamTransport,
  type StreamSessionEventsOptions,
} from "./stream";
import type { SessionDetailsResponse, SessionModelContextResponse } from "./model-context";
import {
  abortableReadRetryDelay,
  isSafeReadMethod,
  isTransientGatewayStatus,
  invalidApiResponseError,
  isTransientRequestError,
  markTransportFailure,
  parseRetryAfterMs,
  readRetryDelayMs,
  resolveReadRetryPolicy,
  type OpenGeniReadRetryOptions,
  type ReadRetryPolicy,
} from "./read-retry";
import type {
  OrganizationSkillReach,
  SkillRecord,
  SkillScope,
  SkillSummary,
  SkillWriteReceipt,
  SaveOrganizationSkillRequest,
  SaveWorkspaceSkillRequest,
  RemoveWorkspaceSkillRequest,
  ApplyWorkspaceSkillRevisionRequest,
} from "./skills";
import {
  streamWorkspaceControlEvents,
  type WorkspaceControlStreamTransport,
} from "./workspace-control-stream";
import {
  streamWorkspaceInteractionRevisions,
  type WorkspaceInteractionRevisionStreamTransport,
} from "./interaction-revision-stream";
import {
  streamWorkspaceLiveEvents,
  type WorkspaceLiveStreamOptions,
  type WorkspaceLiveStreamTransport,
} from "./workspace-live-stream";
import {
  OpenGeniInteractionClient,
  decodeComputerFrameMetadataHeader,
  parseBrowserFrameMetadata,
  type AuthRun,
  type AuthRunListOptions,
  type AuthRunListResponse,
  type AuthRunMutationResponse,
  type AttachedBrowserDevice,
  type AttachedBrowserDeviceListOptions,
  type AttachedBrowserDeviceListResponse,
  type BrowserActionReceipt,
  type BrowserActionRequest,
  type BrowserScreenshotOptions,
  type BrowserClipboard,
  type BrowserDiagnosticBatch,
  type BrowserDomReadRequest,
  type BrowserDomReadResponse,
  type BrowserDiagnosticsOptions,
  type BrowserDownload,
  type BrowserDownloadListResponse,
  type BrowserDownloadSaveRequest,
  type BrowserDownloadSaveResponse,
  type BrowserRecordingSaveProgress,
  type BrowserRecordingSaveRequest,
  type BrowserRecordingSaveResponse,
  type BrowserRecordingSummary,
  type BrowserIdentity,
  type BrowserIdentityListOptions,
  type BrowserIdentityListResponse,
  type BrowserIdentityMutationResponse,
  type BrowserObservation,
  type BrowserFrame,
  type BrowserFrameMetadata,
  type BrowserOpenTargetRequest,
  type BrowserSession,
  type BrowserSessionAttachment,
  type BrowserSessionAttachmentRequest,
  type BrowserSessionHeartbeatResponse,
  type BrowserSessionLifecycleRequest,
  type BrowserSessionListResponse,
  type BrowserSessionMutationResponse,
  type BrowserTargetState,
  type BrowserTargetListResponse,
  type BrowserWorkingCopyAdoptionRequest,
  type BrowserWorkingCopyAdoptionResponse,
  type BrowserWorkingCopyInspection,
  type BrowserRevisionListResponse,
  type ComputerActionReceipt,
  type ComputerActionRequest,
  type ComputerClipboard,
  type ComputerFrame,
  type ComputerObservation,
  type ComputerScreenshotOptions,
  type ComputerSession,
  type ComputerSessionAttachment,
  type ComputerSessionAttachmentRequest,
  type ComputerSessionHeartbeatResponse,
  type ComputerSessionInputPosture,
  type ComputerSessionLifecycleRequest,
  type ComputerSessionListResponse,
  type ComputerSessionMutationResponse,
  type ComputerTargetListResponse,
  type CreateBrowserIdentityRequest,
  type CreateBrowserSessionRequest,
  type CreateComputerSessionRequest,
  type CreateInteractionInterventionRequest,
  type CreateNetworkRouteRequest,
  type CreateSiteAuthConnectionRequest,
  type ExternalAuthInteractiveRequest,
  type ExternalAuthInteractiveResponse,
  type ExternalAuthRunRequest,
  type ExternalAuthRunResponse,
  type InteractionIntervention,
  type InteractionInterventionListOptions,
  type InteractionInterventionListResponse,
  type InteractionInterventionMutationResponse,
  type NetworkRoute,
  type NetworkRouteListOptions,
  type NetworkRouteListResponse,
  type NetworkRouteMutationResponse,
  type PublishBrowserRevisionRequest,
  type PublishBrowserRevisionResponse,
  type ReportAuthRunRequest,
  type ResolveInteractionInterventionRequest,
  type SiteAuthConnection,
  type SiteAuthConnectionListOptions,
  type SiteAuthConnectionListResponse,
  type SiteAuthConnectionMutationResponse,
  type StartAuthRunRequest,
  type UpdateNetworkRouteRequest,
  type UpdateBrowserIdentityRequest,
  type UpdateSiteAuthConnectionRequest,
  type VerifyAuthRunRequest,
  type WorkspaceInteractionRevisionEvent,
} from "./interaction";
import type {
  AccessContext,
  ActivateCodexRealtimeConnectionRequest,
  AddWorkspaceMemberRequest,
  ApiKey,
  BillingEntitlementsResponse,
  CodexAccount,
  CodexAccountsResponse,
  SessionCodexAccountsResponse,
  CodexAppsUpdate,
  CodexRotationSettings,
  CodexOverviewResponse,
  CodexAllocatorUpdate,
  CodexConnectionStatus,
  CodexRealtimeWebrtcRequest,
  CodexRealtimeWebrtcResponse,
  PrepareSessionRealtimeConnectionRequest,
  PrepareSessionRealtimeConnectionResponse,
  GatewayRealtimeConnectRequest,
  GatewayRealtimeConnectResponse,
  SessionRealtimeWebsocketRequest,
  SessionRealtimeWebsocketResponse,
  CodexConnectPoll,
  CodexConnectStart,
  CodexUsage,
  CodexUsageMap,
  ModelConnectionAccessKind,
  ModelConnectionAccessPolicy,
  ModelConnectionAccessResponse,
  SuperGrokAccount,
  SuperGrokAccountsResponse,
  SuperGrokAccountScope,
  SuperGrokAllocatorUpdate,
  SuperGrokConnectionStatus,
  SuperGrokConnectPoll,
  SuperGrokConnectStart,
  SuperGrokRotationSettings,
  BillingSummary,
  BillingUsageResponse,
  InsightsRange,
  WorkspaceInsightsResponse,
  BeginSessionRealtimeRequest,
  CapabilityCatalogItem,
  CapabilityCatalogResponse,
  ConnectorToolPermissionsResponse,
  UpdateConnectorToolPermissionsRequest,
  SessionMcpToolPermissionsResponse,
  UpdateSessionMcpToolPermissionsRequest,
  CapabilityInstallation,
  RemoveCapabilityInstallationResponse,
  ApiIntegrationPreview,
  ApiIntegrationOAuthStartRequest,
  ApiIntegrationUninstallPreview,
  InstallApiIntegrationRequest,
  InstalledApiIntegration,
  IntegrationFacetMutationResult,
  IntegrationFacetRemovalResult,
  IntegrationInstanceFacetsResponse,
  ListIntegrationDefinitionsResponse,
  ListApiIntegrationsResponse,
  MutateIntegrationFacetRequest,
  PreviewApiIntegrationRequest,
  UninstallApiIntegrationRequest,
  UninstallApiIntegrationResult,
  UpsertIntegrationFacetRequest,
  PreviewPluginRequest,
  PluginPreview,
  InstallPluginRequest,
  InstalledPlugin,
  ListInstalledPluginsResponse,
  PluginUninstallPreview,
  UninstallPluginRequest,
  UninstallPluginResult,
  AddDocumentRequest,
  CreateKnowledgeDropRequest,
  MoveDocumentRequest,
  ClientConfig,
  WorkspaceModelAccessPolicy,
  OrganizationModelDefaults,
  UpdateOrganizationModelDefaultsRequest,
  OrganizationInstructionPolicy,
  OrganizationInstructionPolicyRevision,
  SaveOrganizationInstructionPolicyRequest,
  RollbackOrganizationInstructionPolicyRequest,
  ModelAccountSettingsOverview,
  OrganizationModelAccountSettings,
  UpdateOrganizationModelAccountSettingsRequest,
  UpdateWorkspaceModelAccountSettingsRequest,
  WorkspaceModelAccountSettings,
  ModelAccountPreferences,
  SessionModelAccountChoiceResponse,
  SessionUsageLimit,
  SetSessionUsageLimitRequest,
  SetSessionModelAccountChoiceRequest,
  SetSessionModelAccountChoiceResponse,
  UpdateModelAccountPreferencesRequest,
  OrganizationAgentAdminAccess,
  UpdateOrganizationAgentAdminAccessRequest,
  OrganizationPrivacySettings,
  UpdateOrganizationPrivacySettingsRequest,
  OrganizationInferenceResidency,
  UpdateOrganizationInferenceResidencyRequest,
  SessionAdminAccess,
  GrantSessionAdminAccessRequest,
  WorkspaceModelCatalogResponse,
  ModelPickerPreferences,
  UpdateModelPickerPreferencesRequest,
  WorkspaceGatewayCustomModel,
  WorkspaceGatewayCustomModelsResponse,
  CreateWorkspaceGatewayCustomModelRequest,
  DeleteWorkspaceGatewayCustomModelRequest,
  WorkspaceOpenRouterCustomModel,
  WorkspaceOpenRouterCustomModelsResponse,
  CreateWorkspaceOpenRouterCustomModelRequest,
  DeleteWorkspaceOpenRouterCustomModelRequest,
  WorkspaceOpperCustomModel,
  WorkspaceOpperCustomModelsResponse,
  CreateWorkspaceOpperCustomModelRequest,
  DeleteWorkspaceOpperCustomModelRequest,
  OrganizationModelProviderKind,
  ClaudeSubscriptionUsage,
  ClaimClaudeLimitResetRequest,
  ClaimClaudeLimitResetResponse,
  ClaudeSubscriptionOAuthStartResponse,
  ClaudeSubscriptionOAuthCompleteRequest,
  ClaudeSubscriptionOAuthCompleteResponse,
  OrganizationModelProviderConnection,
  UpsertOrganizationModelProviderConnectionRequest,
  RevokeOrganizationModelProviderConnectionRequest,
  OrganizationProviderCustomModel,
  OrganizationProviderCustomModelsResponse,
  CreateOrganizationProviderCustomModelRequest,
  DeleteOrganizationProviderCustomModelRequest,
  SetOrganizationCustomModelListPriceRequest,
  SetOrganizationDeploymentModelListPriceRequest,
  OrganizationDeploymentModel,
  OrganizationDeploymentModelsResponse,
  SetWorkspaceModelKeyListPriceRequest,
  ModelPriceBasisModelsResponse,
  OrganizationCompatibleEndpoint,
  OrganizationCompatibleEndpointsResponse,
  OrganizationAnthropicApiKey,
  OrganizationAnthropicApiKeysResponse,
  AddOrganizationAnthropicApiKeyRequest,
  UpdateOrganizationAnthropicApiKeyRequest,
  CreateOrganizationCompatibleEndpointRequest,
  ReplaceOrganizationCompatibleEndpointKeyRequest,
  CreateOrganizationCompatibleEndpointModelRequest,
  OrganizationCompatibleEndpointModel,
  SetOrganizationCompatibleEndpointModelReasoningRequest,
  WorkspaceRealtimeModelCatalogResponse,
  ClientSessionEventInput,
  UserMessageEventInput,
  CompactSessionContextResult,
  CompleteFileUploadResponse,
  UpdateFileReachRequest,
  UpdateFileReachResponse,
  UpdateFileVisibilityRequest,
  UpdateFileVisibilityResponse,
  ConnectionMetadata,
  PersonalGitHubConnectionStatusResponse,
  PersonalGitHubDisconnectRequest,
  PersonalGitHubOAuthStartRequest,
  PersonalGitHubOAuthStartResponse,
  ListPersonalGitHubRepositoriesOptions,
  ListPersonalGitHubRepositoriesResponse,
  PersonalGitHubRepositorySelectionState,
  ReplacePersonalGitHubRepositorySelectionsRequest,
  VerifyPersonalGitHubRepositorySelectionsRequest,
  CreateApiKeyRequest,
  CreateApiKeyResponse,
  CreateOrganizationApiKeyRequest,
  OrganizationMcpConnection,
  CreatePersonalApiKeyRequest,
  CreatePersonalApiKeyResponse,
  ListPersonalApiKeysResponse,
  OrganizationMcpConnectionList,
  OrganizationServiceAccount,
  ListOrganizationServiceAccountsResponse,
  CreateOrganizationServiceAccountRequest,
  UpdateOrganizationServiceAccountRequest,
  UpdateOrganizationMcpConnectionRequest,
  McpConnectionRequest,
  McpConnectionDecision,
  NativeAppAuthorizeInput,
  NativeAppTokenInput,
  NativeAppRelayInput,
  NativeAppRelay,
  NativeAppRelayPoll,
  NativeAppToken,
  InboxItem,
  InboxSettings,
  MemberNotificationsSetting,
  SessionInboxMute,
  ListInboxResponse,
  UpdateInboxItemInput,
  NativePushDevice,
  RegisterNativePushDeviceInput,
  AgentCall,
  AgentCallHostPhones,
  CreateCapabilityCatalogItemRequest,
  InstallSkillRequest,
  InstallLibrarySkillRequest,
  InstalledSkill,
  ListInstalledSkillsResponse,
  ListLibrarySkillsResponse,
  CreateBillingPortalRequest,
  BillingSubscriptionCatalog,
  BillingAutoTopUpSettings,
  UpdateBillingAutoTopUpRequest,
  CreateBillingAutoTopUpSetupSessionRequest,
  CreateBillingAutoTopUpSetupSessionResponse,
  BillingCardVerificationStatus,
  CreateBillingCardVerificationSessionRequest,
  CreateBillingCardVerificationSessionResponse,
  ConfirmBillingCardVerificationRequest,
  CreateSubscriptionCheckoutRequest,
  CreateSubscriptionCheckoutResponse,
  ChangeBillingSubscriptionRequest,
  CancelBillingSubscriptionRequest,
  BillingSubscriptionChange,
  CreateBillingPortalResponse,
  ListBillingReceiptsQuery,
  ListBillingReceiptsResponse,
  CreateCheckoutRequest,
  BillingCheckoutStatus,
  CreateCheckoutResponse,
  OpenGeniSlackBotInstallRequest,
  AvailableOpenGeniSlackBots,
  OpenGeniSlackAppSetup,
  OpenGeniSlackBotOrganizationAccess,
  UpdateOpenGeniSlackBotOrganizationAccess,
  OpenGeniSlackBotInstallStart,
  SlackChannelRouteListResponse,
  SlackReactionChannelListResponse,
  UpdateSlackChannelRoutesRequest,
  FikenInstallRequest,
  FikenOAuthStartRequest,
  FikenOAuthStartResponse,
  CreateConnectionRequest,
  CreateDocumentBaseRequest,
  CreateFileUploadRequest,
  CreateFileUploadResponse,
  FileUploadPart,
  CreateGitHubAppManifestRequest,
  CreateGitHubAppManifestResponse,
  CreateScheduledTaskRequest,
  CreateSessionRequest,
  CreateSessionResponse,
  CreateRigRequest,
  CreateWorkspaceRequest,
  EnsureWorkspaceRequest,
  EnsureWorkspaceResponse,
  DeviceEnrollmentApproveRequest,
  DeviceEnrollmentApproveResponse,
  DeviceEnrollmentDenyResponse,
  DeviceEnrollmentLookupResponse,
  MintEnrollTokenRequest,
  MintEnrollTokenResponse,
  EndSessionRealtimeRequest,
  DiscoverMcpCapabilitiesResponse,
  Document,
  DocumentBase,
  EnableCapabilityRequest,
  FileAsset,
  FileDownloadUrlResponse,
  GitHubActionPoliciesResponse,
  GitHubActionPolicyActorState,
  GitHubAppInfo,
  GitHubRepositoriesResponse,
  GoogleDriveBrowseResponse,
  GoogleDriveDisconnectRequest,
  SaveGoogleDriveIntegrationSourceRequest,
  GoogleDriveLifecycleActionRequest,
  ListApiKeysResponse,
  ListOrganizationSessionsOptions,
  ListManagedOrganizationMembershipsResponse,
  ListUserResourceAuthoritiesOptions,
  ListUserResourceAuthoritiesResponse,
  IssueUserResourceGrantRequest,
  UserResourceGrantMutationResponse,
  UpdateGitHubActionPolicyRequest,
  RevokeUserResourceGrantResponse,
  OwnResourceReachKind,
  OwnResourceReachResponse,
  OwnResourcesResponse,
  SetOwnResourceReachRequest,
  SetOwnResourceReachResponse,
  ListOrganizationInvitationsPageResponse,
  ListOrganizationAdministrationMembersResponse,
  ListOrganizationMemberNamesResponse,
  ListOrganizationProductUsersResponse,
  AcceptOrganizationInvitationRequest,
  AcceptOrganizationInvitationResponse,
  AcceptOrganizationRecoveryCustodyRequest,
  ConfigureOrganizationRecoveryPolicyRequest,
  CreateOrganizationInvitationRequest,
  CreateAdditionalOrganizationRequest,
  CreateAdditionalOrganizationResponse,
  CreateOrganizationRequest,
  CreateOrganizationResponse,
  CreateOrganizationWorkspaceRequest,
  OrganizationInvitation,
  OrganizationAdministrationOverview,
  OrganizationAdministrationOverviewQuery,
  OrganizationWorkspaceAccessQuery,
  OrganizationMember,
  OrganizationRecoveryMutationResponse,
  OrganizationRecoveryOperationCommandRequest,
  OrganizationRecoveryOverview,
  OrganizationSessionListResponse,
  OrganizationWorkspaceAccess,
  OrganizationWorkspaceAccessMember,
  OrganizationRetentionPolicy,
  OrganizationSummary,
  RevokeOrganizationInvitationRequest,
  RevokeOrganizationWorkspaceMemberRequest,
  RevokeOrganizationWorkspaceMemberResponse,
  PutOrganizationWorkspaceMemberRequest,
  UpdateOrganizationMemberRequest,
  UpdateOrganizationNameRequest,
  DisableOrganizationRecoveryPolicyRequest,
  StartOrganizationRecoveryOperationRequest,
  UpdateOrganizationWorkspaceRequest,
  UpdateOrganizationRetentionPolicyRequest,
  MachinesResponse,
  MetricSample,
  MachineMetricsSeriesResponse,
  RemoveEnrollmentRequest,
  RemoveEnrollmentResponse,
  MachineOperationPolicy,
  UpdateMachineOperationPolicyRequest,
  UpdateMachineAgentResponse,
  EnableMachineScreenControlResponse,
  ChangeMachineAudienceRequest,
  ChangeMachineAudienceResponse,
  MachineAudiencePreview,
  MachineAudiencePreviewRequest,
  OpenMachinePrivacySettingsRequest,
  OpenMachinePrivacySettingsResponse,
  SwapActiveSandboxRequest,
  SwapActiveSandboxResponse,
  ContinueSessionWaitingWorkResponse,
  ListWorkspaceMembersResponse,
  ListWorkspaceMemberCandidatesResponse,
  ListSlackUserLinkAccessRequestsResponse,
  PrepareSlackUserLinkAccessRequest,
  SlackUserLinkAccessMutationRequest,
  SlackUserLinkAccessRequest,
  ApproveSlackUserLinkAccessRequest,
  RetainedScreenshotDownload,
  RetainedScreenshotDownloadOptions,
  RetainedArtifactDownload,
  RetainedArtifactDownloadOptions,
  RetainedArtifactReference,
  RetainedArtifactContent,
  RetainedArtifactContentOptions,
  RetainedArtifactMetadata,
  UpdateVideoGenerationPolicyRequest,
  VideoArtifactPlaybackSource,
  VideoGenerationOperationSummary,
  VideoGenerationPolicy,
  WorkspaceVideoGenerationSettings,
  PreviewSkillImportRequest,
  PrivateScheduledTaskSummary,
  ScheduledTask,
  ScheduledTaskAccessAttention,
  ScheduledTaskRun,
  ForkSessionRequest,
  ForkSessionResponse,
  Session,
  ChatSession,
  ChatSessionListResponse,
  ChatSessionLineageResponse,
  SessionResponseMode,
  SessionConfiguration,
  SessionStatus,
  WorkClaimSubjectType,
  SessionBackgroundCommandListResponse,
  CancelSessionBackgroundCommandResult,
  SessionListResponse,
  SessionListEntryResponse,
  SessionTenancyCreateCapabilities,
  AgentTopologyPageResponse,
  UpdateSessionChannelRequest,
  UpdateSessionAttentionRequest,
  UpdateSessionArchiveRequest,
  UpdateSessionRetentionRequest,
  UpdateSessionUnattendedRequest,
  UpdateSessionPinRequest,
  UpdateSessionVisibilityRequest,
  UpdateSessionVisibilityResponse,
  SessionVisibility,
  SessionShareLink,
  SessionShareLinkList,
  SessionShareLinkState,
  SessionLink,
  SessionLinksResponse,
  SessionPullRequestResponse,
  AddSessionLinkRequest,
  SharedSession,
  SessionVisibilityChangePreview,
  SessionScopeSubjectId,
  SessionEvent,
  SessionEventCompactResult,
  SessionEventCompactResultOptions,
  SessionEventListOptions,
  SessionEventPage,
  SessionGoal,
  SessionGoalRevision,
  ListSessionGoalRevisionsOptions,
  ListSessionGoalRevisionsResponse,
  RejectSessionGoalRevisionRequest,
  RejectSessionGoalRevisionResponse,
  RollbackSessionGoalRevisionRequest,
  SessionHumanInputRequest,
  SessionLineageResponse,
  SessionRealtimeMutationResponse,
  SyncSessionRealtimeLedgerRequest,
  SyncSessionRealtimeLedgerResponse,
  RenewSessionRealtimeRequest,
  UpdateSessionMcpApprovalPolicyRequest,
  UpdateSessionMcpApprovalPolicyResponse,
  SessionQueueSnapshot,
  SessionQueueMutationResponse,
  SessionCommandReceipt,
  SessionPromptRouting,
  ComposerDraft,
  DeleteSessionQueueItemRequest,
  EditSessionQueueItemRequest,
  MoveSessionQueueItemRequest,
  NewSessionDraft,
  SaveComposerDraftRequest,
  SubmitComposerDraftRequest,
  SubmitComposerDraftResponse,
  SaveNewSessionDraftRequest,
  SteerSessionQueueItemRequest,
  SessionControlResponse,
  SessionRetryRequest,
  SandboxRecoveryProjection,
  SandboxRecoveryRequest,
  SandboxRecoveryResponse,
  SessionRetryResponse,
  WorkspaceInferenceControlResponse,
  WorkspaceControlEvent,
  SessionTurn,
  SubmitHumanInputResponseRequest,
  SessionCapabilities,
  AttachViewerRequest,
  AttachViewerResponse,
  AcknowledgeStreamRequest,
  AcknowledgeStreamResponse,
  ViewerHeartbeatRequest,
  ViewerHeartbeatResponse,
  FsListRequest,
  FsListResponse,
  FsListBatchRequest,
  FsListBatchResponse,
  FsReadRequest,
  FsReadResponse,
  PublishSandboxFileArtifactRequest,
  SandboxFileArtifactReceipt,
  SandboxFileArtifactUploadProgress,
  FsWriteRequest,
  FsWriteResponse,
  FsDeleteRequest,
  FsDeleteResponse,
  FsMoveRequest,
  FsMoveResponse,
  FsMkdirRequest,
  FsMkdirResponse,
  GitStatusRequest,
  GitStatusResponse,
  GitDiffRequest,
  GitDiffResponse,
  GitReadBatchRequest,
  GitReadBatchResponse,
  GitLogRequest,
  GitLogResponse,
  GitShowRequest,
  GitShowResponse,
  GetWorkspaceCaptureResponse,
  GetWorkspaceCaptureFileResponse,
  TerminalExecRequest,
  TerminalExecResponse,
  PtyOpenRequest,
  PtyOpenResponse,
  PtyWriteRequest,
  PtyResizeRequest,
  PtyCloseRequest,
  TranscribeAudioResponse,
  UpdateConnectionRequest,
  RefreshScheduledTaskAccessRequest,
  UpdateScheduledTaskRequest,
  UpdateSessionGoalRequest,
  ApplySessionGoalRevisionRequest,
  UpdateSessionRequest,
  UpdateSessionToolPolicyRequest,
  ContinueAfterCapabilitySetupRequest,
  ContinueAfterCapabilitySetupResponse,
  UpdateSessionAgentRequest,
  UpdateSessionSkillsRequest,
  RemoveSessionResourcesRequest,
  UpdateRigRequest,
  UpdateOrganizationComputeReachRequest,
  OrganizationComputeReachResponse,
  ListOrganizationMachinesResponse,
  ListOrganizationRigsResponse,
  UpdateWorkspaceMemberRequest,
  UpdateWorkspaceModelAccessPolicyRequest,
  UpdateWorkspaceRequest,
  UpdateWorkspaceSettingsRequest,
  MemberDefaultExecutionTarget,
  PersonalInstructionChange,
  PersonalInstructionHistory,
  PersonalInstructions,
  WorkspaceDefaultExecutionTarget,
  SetWorkspaceDefaultRigRequest,
  FileUploadData,
  FileUploadSource,
  UploadFileInput,
  Channel,
  CreateChannelRequest,
  ReorderChannelsRequest,
  UpdateChannelRequest,
  Rig,
  RigVersion,
  RigChange,
  ProposeRigChangeRequest,
  WorkspaceMember,
  WorkspaceMemberCandidate,
  Workspace,
  WorkspaceListPage,
  WorkspaceListPageOptions,
  ListConnectionsResponse,
  WorkspaceAttentionCounts,
  ListSlackInstallationBindingsResponse,
  SlackInstallationBinding,
  ConnectionResponse,
  OAuthStartRequest,
  OAuthStartResponse,
  SocialConnection,
  SocialOAuthStartRequest,
  SkillImportPreview,
  SkillUninstallPreview,
  UninstallSkillRequest,
  UninstallSkillResult,
  OfficeWorkbook,
  OfficeWorkbookTicket,
} from "./types";
import { GENERATED_VIDEO_MAX_BYTES } from "./types";
import {
  parseRetainedGeneratedImageReference,
  parseRetainedWorkspaceFileReference,
} from "./retained-artifacts";
import type {
  ActivateWorkspaceInstructionPolicyRequest,
  CreateWorkspaceInstructionPolicyDraftRequest,
  CreateWorkspaceInstructionPolicyOnboardingProposalRequest,
  ImportLegacyWorkspaceInstructionPolicyDraftRequest,
  RollbackWorkspaceInstructionPolicyRequest,
  WorkspaceInstructionPolicyActivationResponse,
  WorkspaceInstructionPolicyDiffRequest,
  WorkspaceInstructionPolicyDiffResponse,
  WorkspaceInstructionPolicyListOptions,
  WorkspaceInstructionPolicyListResponse,
  WorkspaceInstructionPolicyOnboardingProposal,
  WorkspaceInstructionPolicyOnboardingProposalListOptions,
  WorkspaceInstructionPolicyOnboardingProposalListResponse,
  WorkspaceInstructionPolicyRevision,
} from "./workspace-instruction-policies";
import type {
  GovernedLearningActivationUndoReceipt,
  WorkspaceLearningHistoryOptions,
  WorkspaceLearningHistoryResponse,
} from "./workspace-learning";
import type {
  ActivateCompanyProfileRevisionRequest,
  CompanyProfileAgentPolicy,
  CompanyProfileDiffRequest,
  CompanyProfileDiffResponse,
  CompanyProfileListOptions,
  CompanyProfileListResponse,
  CompanyProfileMutationResponse,
  CompanyProfileRevision,
  RollbackCompanyProfileRequest,
  UpdateCompanyProfileRequest,
  UpdateCompanyProfileAgentPolicyRequest,
} from "./company-profile";
import type {
  WorkspaceStateExportResponse,
  WorkspaceStateGetOptions,
  WorkspaceStateResponse,
} from "./workspace-state";
import type {
  ActivatePreferenceRegistryRevisionRequest,
  ChangePreferenceRegistryScopeRequest,
  CorrectPreferenceRegistryRequest,
  CreatePreferenceRegistryProposalRequest,
  DeactivatePreferenceRegistryRequest,
  PreferenceRegistryDetailResponse,
  PreferenceRegistryFullContent,
  PreferenceRegistryListOptions,
  PreferenceRegistryListResponse,
  PreferenceRegistryMutationResponse,
  PreferenceRegistryRecord,
  PreferenceRegistrySnapshot,
  RejectPreferenceRegistryProposalRequest,
  SupersedePreferenceRegistryRequest,
} from "./preference-registry";
import {
  OPENGENI_API_CONTRACT_HEADER,
  OPENGENI_API_CONTRACT_REVISION,
  OPENGENI_CORRELATION_HEADER,
  OPENGENI_SDK_VERSION_HEADER,
  OPENGENI_SESSION_CHAT_ACCEPT,
  COMPUTER_SCREENSHOT_MAX_BYTES,
  RETAINED_OUTPUT_MAX_PAGE_BYTES,
} from "./types";
import { sha256Hex } from "@opengeni/contracts/values";

function sessionListQuery(options: {
  siteAccessId?: string;
  originSiteId?: string;
  limit?: number;
  parentSessionId?: string | null;
  scopeSubjectId?: SessionScopeSubjectId;
}): Record<string, string> {
  const { limit, parentSessionId, scopeSubjectId } = options;
  const query: Record<string, string> = {};
  if (options.originSiteId) query.originSiteId = options.originSiteId;
  if (options.siteAccessId) query.siteAccessId = options.siteAccessId;
  if (limit !== undefined) query.limit = String(limit);
  if (parentSessionId !== undefined) query.parentSessionId = parentSessionId ?? "null";
  if (scopeSubjectId !== undefined) query.scopeSubjectId = scopeSubjectId;
  return query;
}

/**
 * Which Slack installation a legacy Slack agent call is for. The Slack agent
 * list shows an agent once per installation; pass that record's
 * `connectionId`. Channels and intros of an agent in several installations
 * need it (`slack_agent_installation_required`) unless exactly one of them
 * belongs to the path workspace; other calls act on the
 * agent itself and only use it to pick which record they return.
 */
export type SlackAgentInstallationOptions = {
  connectionId?: string;
};

function slackAgentInstallationQuery(
  options: SlackAgentInstallationOptions,
  extra: Record<string, string> = {},
): string {
  const query = new URLSearchParams(extra);
  if (options.connectionId) query.set("connectionId", options.connectionId);
  const text = query.toString();
  return text ? `?${text}` : "";
}

export type SessionListPageOptions = {
  /** Chats available to this viewer in a private console Site; "current" inside its frame. */
  siteAccessId?: string;
  /** Complete content-free totals for an authorized root page. */
  includeTotals?: boolean;
  /** Filter attention rows before pagination. */
  needsYouOnly?: boolean;
  /** Only read-only sessions moved to the idle-session archive. */
  contentArchivedOnly?: boolean;
  /**
   * Only workstreams the caller started or messaged directly (any session in
   * the tree). Agent-relayed messages do not count.
   */
  mineOnly?: boolean;
  /** Created through this Site. In a Site-bound client, "current" resolves to its own Site. */
  originSiteId?: string;
  /**
   * Conversations that run inside a Site are left out of ordinary lists.
   * `include` lists them as ordinary rows; `group` (a root page) keeps them
   * out of the rows and returns one `siteGroups` entry per Site and project.
   * Older servers omit the `siteConversations` receipt and the Site rows.
   */
  siteConversations?: "include" | "group";
  limit?: number;
  parentSessionId?: string | null;
  /** Only sessions carrying this exact opaque end-user label. */
  scopeSubjectId?: SessionScopeSubjectId;
  cursor?: string;
  search?: string;
  /** Restrict rows to one workspace project; null selects unfiled rows. */
  channelId?: string | null;
  /**
   * Restrict rows to the exact frozen session creator identity. Omit `kind` to
   * include every session the subject created, whichever kind it was frozen as.
   */
  createdBy?: { kind?: "subject" | "service"; subjectId: string };
  /** Inclusive ISO-8601 activity lower bound. */
  updatedFrom?: string;
  /** Exclusive ISO-8601 activity upper bound. */
  updatedBefore?: string;
  /** Inclusive ISO-8601 creation lower bound. */
  createdFrom?: string;
  /** Exclusive ISO-8601 creation upper bound. */
  createdBefore?: string;
  /**
   * Only these sessions, at most 200 ids. Narrows the caller's ordinary list
   * (other filters, archive status and Site scope still apply); never widens it.
   * Pass `archiveStatus: "all"` to include archived sessions.
   */
  sessionIds?: readonly string[];
  /**
   * Only runs of this automation: sessions whose `scheduledTaskId` is it.
   * Older servers ignore the filter, so the read fails on them.
   */
  scheduledTaskId?: string;
  /**
   * `group`: runs of one automation that match the page are one row (its
   * newest run by activity, with `scheduledRuns.count`), and the cursor pages
   * by rows. Older servers list every run and omit the `scheduledRuns`
   * receipt; check it before relying on the folding.
   */
  scheduledRuns?: "group";
  /** Return only the complete personal pinned projection. */
  pinsOnly?: boolean;
  /** Skip pinned details when the pinned section is loaded separately. Defaults to true. */
  includePinned?: boolean;
  /** Return archived root chats instead of the active session list. */
  archivedOnly?: boolean;
  /** `archivedAt` orders archived chats by when they were archived. */
  sortBy?: "updatedAt" | "createdAt" | "name" | "archivedAt";
  archiveStatus?: "active" | "archived" | "all";
  /** Stop this caller's finite page read when its owning route is abandoned. */
  signal?: AbortSignal | undefined;
};

const SESSION_PAGE_FILTER_KEYS = [
  "siteAccessId",
  "originSiteId",
  "channelId",
  "createdBy",
  "updatedFrom",
  "updatedBefore",
  "createdFrom",
  "createdBefore",
  "sessionIds",
  "scheduledTaskId",
] as const;
const SESSION_PAGE_STRING_QUERY_KEYS = [
  "updatedFrom",
  "updatedBefore",
  "createdFrom",
  "createdBefore",
  "sortBy",
  "archiveStatus",
  "scheduledTaskId",
  "scheduledRuns",
] as const;

function hasSessionPageFilters(options: SessionListPageOptions): boolean {
  return (
    Boolean(options.needsYouOnly) ||
    Boolean(options.contentArchivedOnly) ||
    Boolean(options.mineOnly) ||
    SESSION_PAGE_FILTER_KEYS.some((key) => options[key] !== undefined)
  );
}

/** A workspace list page; an older API's historical array is its whole list. */
function workspaceListPage(
  response: WorkspaceListPage | Workspace[],
  cursor: string | undefined,
): WorkspaceListPage {
  if (!Array.isArray(response)) {
    if (!Array.isArray(response?.workspaces))
      throw new Error("The workspace list page has no workspaces");
    return { workspaces: response.workspaces, nextCursor: response.nextCursor ?? null };
  }
  // Rolling compatibility: an older API ignores `view=page` and returns its
  // historical array. Never pretend it honored a cursor.
  if (cursor) throw new Error("The connected API does not support workspace pages");
  return { workspaces: response, nextCursor: null };
}

function unsupportedSessionPage(feature: string): Error {
  return new Error(`The connected API does not support ${feature}`);
}

function sessionPath(workspaceId: string, sessionId: string): string {
  return `/v1/workspaces/${workspaceId}/sessions/${sessionId}`;
}

/**
 * Web-standard fetch response accepted by the SDK.
 *
 * The project global `Response` type includes Bun's non-standard `textStream()`
 * method and the newer `bytes()` method. Fetch implementations such as Expo do
 * not necessarily provide either member, and the SDK does not use them, so
 * they must not be part of the adapter boundary.
 */
export type FetchResponse = Omit<Response, "bytes" | "clone" | "textStream"> & {
  clone(): FetchResponse;
};

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<FetchResponse>;

export type WorkspaceControlEventPage = {
  events: WorkspaceControlEvent[];
  bytes: number;
  truncated: boolean;
  nextAfter: number | null;
};

/** What one safe-read attempt observed, for the retry decision. */
type ReadAttemptOutcome = {
  /** `fetch` or the response body rejected (reset connection, HTTP/2 error, ...). */
  transportFailure: boolean;
  /** A real 502, 503 or 504 response. */
  gatewayFailure: boolean;
  retryAfterMs: number | null;
};

export type OpenGeniClientOptions = {
  /** Explicit compatibility for an API predating targeted tool calls. No automatic downgrade. */
  toolGatewayMode?: "target" | "catalog";
  /** Base URL of the Opengeni API, e.g. `https://api.example.com`. */
  baseUrl: string;
  /** Opengeni API key, sent as `Authorization: Bearer <apiKey>`. */
  apiKey?: string;
  /** Extra headers (static or computed per request) merged into every call. */
  headers?: Record<string, string> | (() => Record<string, string>);
  /** Custom fetch implementation. Defaults to the global `fetch`. */
  fetch?: FetchLike;
  /**
   * Optional causal clock for shared session projection GETs. The selected
   * request generation is retained for observers that join after launch.
   */
  beginSharedRead?: (() => number) | undefined;
  /** Positive deadline for interactive session commands. Defaults to 15 seconds. */
  sessionCommandTimeoutMs?: number;
  /**
   * Whether a person's messages carry this device's IANA time zone when the
   * caller does not set `timeZone` itself, so the agent sees their local time.
   * `"auto"` (the default) does this only in a browser or React Native app,
   * where the device clock belongs to the person typing; servers never
   * attach their own zone. `false` never fills it in. An explicit, valid
   * `timeZone` on a message is always sent.
   */
  messageTimeZone?: "auto" | false | undefined;
  /**
   * How this client treats an API that advertises a different
   * `x-opengeni-api-contract` revision.
   *
   * - `"strict"`: fail with `OpenGeniApiContractMismatchError` so a browser
   *   page served alongside the API can reload onto the matching bundle.
   * - `"compatible"`: keep working. Within a major release train the API is
   *   additive (see the compatibility policy), and the API admits bearer
   *   (API key / delegated token) mutations from older SDK revisions, so a
   *   backend pinned to an older SDK is not broken by every deployment.
   *
   * Defaults to `"strict"` in a browser client without an `apiKey`, and to
   * `"compatible"` everywhere else.
   */
  apiContract?: "strict" | "compatible" | undefined;
  /**
   * Bounded quiet retry for safe JSON reads (`GET`/`HEAD`) that fail
   * transiently: a transport error or a 502, 503 or 504 (honoring
   * `Retry-After`). This rides out API rolling deploys and short network
   * blips. Mutations are never retried. On by default (4 attempts within
   * 5 seconds); pass `false` to turn it off or options to tune it.
   */
  readRetry?: OpenGeniReadRetryOptions | false | undefined;
};

function defaultApiContractMode(options: OpenGeniClientOptions): "strict" | "compatible" {
  if (options.apiContract) return options.apiContract;
  const browser = typeof window !== "undefined" && typeof document !== "undefined";
  return browser && !options.apiKey ? "strict" : "compatible";
}

/** A browser page or React Native app, where the device clock is the person's own. */
function runsOnPersonsDevice(): boolean {
  if (typeof window !== "undefined" && typeof document !== "undefined") return true;
  const nav = (globalThis as { navigator?: { product?: unknown } }).navigator;
  return nav?.product === "ReactNative";
}

/**
 * One person's message body with its `timeZone` settled: a valid explicit zone,
 * else (when enabled) the device's zone, else none. `automatic` marks a zone the
 * caller did not choose, which may be dropped for a server that predates it.
 */
function withMessageTimeZone<T extends { timeZone?: string | undefined }>(
  body: T,
  mode: OpenGeniClientOptions["messageTimeZone"],
): { body: T; automatic: boolean } {
  const { timeZone: requested, ...rest } = body;
  // A zone the caller chose is used as is, or dropped when it is unusable;
  // it is never swapped for the device's zone.
  if (requested !== undefined && requested !== null) {
    const explicit = normalizeMessageTimeZone(requested);
    return {
      body: (explicit ? { ...rest, timeZone: explicit } : rest) as T,
      automatic: false,
    };
  }
  const device = mode !== false && runsOnPersonsDevice() ? currentMessageTimeZone() : undefined;
  return device
    ? { body: { ...rest, timeZone: device } as T, automatic: true }
    : { body: rest as T, automatic: false };
}

function withoutMessageTimeZone<T extends { timeZone?: string | undefined }>(body: T): T {
  const { timeZone: _timeZone, ...rest } = body;
  return rest as T;
}

/**
 * Whether a request was refused only because the server (or an embedding
 * host's session relay or Site frame guard) predates message time zones:
 * older servers reject unknown fields on the strict message and steer bodies
 * with these messages, older relays refuse unknown create fields by name, and
 * older Site hosts refuse a frame field they do not list.
 */
function rejectsMessageTimeZoneField(error: unknown): boolean {
  if (!(error instanceof OpenGeniApiError)) return false;
  const text = `${error.message}\n${error.body}`;
  if (error.status === 422) return /invalid (session event|steer request)/.test(text);
  if (error.status === 403) {
    const field = error.details?.field;
    return (
      error.details?.code === "site_frame_field_forbidden" &&
      typeof field === "string" &&
      /(^|\.)timeZone$/.test(field)
    );
  }
  return error.status === 400 && /timeZone\W+cannot be set/.test(text);
}

/** Per-request cancellation for operations whose caller owns an AbortSignal. */
export type OpenGeniRequestOptions = {
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
  /** Opt-in void response handling for focused helpers using the shared transport. */
  responseType?: "json" | "void";
};

/** Narrowing filters for BrowserSession/ComputerSession inventories. Filters
 *  never grant access; omitted filters return the complete workspace history. */
export type InteractionSessionListOptions = OpenGeniRequestOptions & {
  /** Only sessions associated with this agent session. */
  associatedSessionId?: string | undefined;
  /** false omits ended and failed sessions. */
  includeTerminal?: boolean | undefined;
};

function interactionSessionListQuery(options: InteractionSessionListOptions): {
  query: Record<string, string>;
  request: OpenGeniRequestOptions;
} {
  const { associatedSessionId, includeTerminal, ...request } = options;
  return {
    query: {
      ...(associatedSessionId ? { associatedSessionId } : {}),
      ...(includeTerminal !== undefined ? { includeTerminal: String(includeTerminal) } : {}),
    },
    request,
  };
}

export type SharedSessionReadOptions = {
  /**
   * Observe the selected shared network GET's actual start. A caller joining
   * an already-started request receives its retained generation when the
   * client has a `beginSharedRead` clock.
   */
  onRequestStart?: ((readGeneration?: number) => void) | undefined;
  /**
   * Stop this caller's interest in the shared read. The native request is
   * aborted only after every caller that joined the same generation has
   * stopped waiting for it.
   */
  signal?: AbortSignal | undefined;
};

export type GetSessionOptions = SharedSessionReadOptions & {
  /**
   * Require a network read generation that starts no earlier than this call.
   * Concurrent callers targeting the same successor generation still share it.
   */
  fresh?: boolean;
};

export type GetSessionLineageOptions = SharedSessionReadOptions;

type SingleFlightReadEntry = {
  controller: AbortController;
  consumers: number;
  generation: number;
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  started: boolean;
  stamp?: number | undefined;
  listeners: Set<(readGeneration?: number) => void>;
};

function createSingleFlightReadEntry(
  generation: number,
  onRequestStart?: (readGeneration?: number) => void,
): SingleFlightReadEntry {
  let resolve!: (value: unknown) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<unknown>((entryResolve, entryReject) => {
    resolve = entryResolve;
    reject = entryReject;
  });
  return {
    controller: new AbortController(),
    consumers: 0,
    generation,
    promise,
    resolve,
    reject,
    started: false,
    listeners: new Set(onRequestStart ? [onRequestStart] : []),
  };
}

/** Follow-up prompt fields accepted by both queue and Steer. Session tools are updated separately. */
export type SendMessageInput = UserMessageEventInput["payload"] & {
  clientEventId?: string;
};

function assertNoMessageTools(input: object): void {
  if (Object.prototype.hasOwnProperty.call(input, "tools")) {
    throw new TypeError(
      "Message-level tools are not supported; update the session tool policy before sending.",
    );
  }
}

export type SteerMessageResult = {
  /** The accepted `user.message` event. */
  accepted: SessionEvent;
  /** The exact turn created for this message in the same server transaction. */
  turn: SessionTurn;
  /** Durable proof that this exact operation committed. */
  receipt: SessionCommandReceipt;
  /** Server-owned destination at admission time. */
  routing: SessionPromptRouting;
  /** Number of live attempts durably asked to stop by this atomic Steer. */
  interruptionCount: number;
  /**
   * The chat runs on another person's personal machine, so the message waits
   * for its owner instead of steering: the owner's next message brings it to
   * the agent, or it runs once the chat moves to a machine you may use. Older
   * servers omit it.
   */
  waitsForMachineOwner?: boolean | undefined;
  /** True when this response came from the command's immutable idempotency receipt. */
  replay: boolean;
};

export type TranscribeAudioInput = {
  audio: Blob | File | Uint8Array;
  mimeType: string;
  durationSeconds?: number | undefined;
  /** ISO 639-1 or 639-3 code of what is spoken ("nb", "en"); omitted means detect. */
  language?: string | undefined;
  signal?: AbortSignal | undefined;
};

function normalizeScheduledTaskMachineTarget<
  T extends CreateScheduledTaskRequest | UpdateScheduledTaskRequest,
>(request: T): T {
  if (!("agentConfig" in request) || !request.agentConfig?.machineTarget) {
    return request;
  }
  const { workingDir, ...machineTarget } = request.agentConfig.machineTarget;
  if (workingDir === undefined) {
    return request;
  }
  const normalizedWorkingDir = workingDir.trim();
  return {
    ...request,
    agentConfig: {
      ...request.agentConfig,
      machineTarget: {
        ...machineTarget,
        ...(normalizedWorkingDir ? { workingDir: normalizedWorkingDir } : {}),
      },
    },
  };
}

function eventPageQuery(options: { limit?: number; cursor?: string }): Record<string, string> {
  return {
    ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
    ...(options.cursor ? { cursor: options.cursor } : {}),
  };
}

/**
 * Typed client for the Opengeni public API. Framework-agnostic: only needs
 * WHATWG `fetch` + streams, so it runs in Node 18+, Bun, Deno, browsers, and
 * edge runtimes.
 */
function createLazyToolsFacade(transport: OpenGeniToolTransport): OpenGeniToolsFacade {
  return {
    forWorkspace(workspaceId: string): OpenGeniWorkspaceTools {
      const normalizedWorkspaceId = workspaceId.trim();
      if (!normalizedWorkspaceId) throw new TypeError("workspaceId is required");
      let workspaceTools: Promise<OpenGeniWorkspaceTools> | undefined;
      const load = (): Promise<OpenGeniWorkspaceTools> =>
        (workspaceTools ??= import("./tools").then(({ OpenGeniToolsClient }) =>
          new OpenGeniToolsClient(transport).forWorkspace(normalizedWorkspaceId),
        ));
      const node = (path: readonly string[]): OpenGeniWorkspaceTools =>
        new Proxy(
          (async (...args: unknown[]) => {
            let target: unknown = await load();
            for (const segment of path) {
              target = (target as Record<string, unknown>)[segment];
            }
            if (typeof target !== "function") throw new TypeError("Tool path is not callable");
            return await Reflect.apply(target, undefined, args);
          }) as unknown as OpenGeniWorkspaceTools,
          {
            get: (_target, property) => {
              if (property === "then") return undefined;
              if (typeof property !== "string") return undefined;
              return node([...path, property]);
            },
          },
        );
      return new Proxy(Object.create(null) as OpenGeniWorkspaceTools, {
        get: (_target, property) => {
          if (property === "$targetProtocol")
            return transport.toolGatewayMode === "catalog" ? undefined : 1;
          if (property === "then") return undefined;
          if (typeof property !== "string") return undefined;
          return node([property]);
        },
      });
    },
  };
}

type ChatSessionMethods =
  | "createSession"
  | "getSession"
  | "updateSession"
  | "updateSessionToolPolicy"
  | "updateSessionAgent"
  | "updateSessionSkills"
  | "removeSessionResources"
  | "listSessions"
  | "listSessionPage"
  | "updateSessionPin"
  | "updateSessionAttention"
  | "updateSessionArchive"
  | "updateSessionRetention"
  | "updateSessionUnattended"
  | "getSessionLineage"
  | "updateSessionChannel";
type ClientCloneMethods = "withHeaders" | "asUser" | "asService";
type ChatResult<Result> =
  Result extends Promise<infer Value>
    ? Promise<
        Value extends Session
          ? Omit<Value, "instructions" | "skills" | "effectiveTools"> &
              Partial<Pick<Value, "instructions" | "skills" | "effectiveTools">>
          : Value extends Session[]
            ? ChatSession[]
            : Value extends SessionListResponse
              ? ChatSessionListResponse
              : Value extends SessionLineageResponse
                ? ChatSessionLineageResponse
                : Value
      >
    : Result extends OpenGeniClient
      ? ChatClient<Result>
      : Result;

/** Explicit compact session methods; every other SDK method keeps its existing signature. */
export type ChatClient<Client extends OpenGeniClient = OpenGeniClient> = Omit<
  Client,
  ChatSessionMethods | ClientCloneMethods
> & {
  [
    Method in Extract<keyof Client, ChatSessionMethods | ClientCloneMethods>
  ]: Client[Method] extends (...args: infer Args) => infer Result
    ? (...args: Args) => ChatResult<Result>
    : never;
};

/** Sends requests for every API area: base URL, headers, retries, shared reads and errors. @internal */
class ApiTransport {
  protected sessionResponse: SessionResponseMode = "full";
  protected externalActorHeader?: string;
  protected serviceInitiatorHeader?: string | undefined;
  protected serviceContextHeader?: string | undefined;
  protected readonly baseUrl: string;
  protected readonly options: OpenGeniClientOptions;
  protected readonly fetchImpl: FetchLike;
  protected readonly sessionCommandTimeoutMs: number;
  protected readonly apiContractStrict: boolean;
  protected readonly readRetryPolicy: ReadRetryPolicy | null;
  private readonly active = new Map<string, SingleFlightReadEntry>();
  private readonly generations = new Map<string, number>();
  private readonly queued = new Map<string, SingleFlightReadEntry>();
  protected warnedMissingResponseHeaders = false;

  constructor(options: OpenGeniClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.options = options;
    // Bind lazily so environments that polyfill fetch after module load work.
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    const sessionCommandTimeoutMs = options.sessionCommandTimeoutMs ?? 15_000;
    if (!Number.isFinite(sessionCommandTimeoutMs) || sessionCommandTimeoutMs <= 0) {
      throw new RangeError("sessionCommandTimeoutMs must be a finite positive number");
    }
    this.sessionCommandTimeoutMs = sessionCommandTimeoutMs;
    this.apiContractStrict = defaultApiContractMode(options) === "strict";
    this.readRetryPolicy = resolveReadRetryPolicy(options.readRetry);
  }

  protected sharedRead<T>(
    key: string,
    read: (signal: AbortSignal) => Promise<T>,
    options: GetSessionOptions = {},
  ): Promise<T> {
    if (options.signal?.aborted) {
      return Promise.reject(options.signal.reason ?? domException("Request aborted", "AbortError"));
    }
    const existing = this.active.get(key);
    if (existing) {
      if (!options.fresh) {
        this.observeRead(existing, options.onRequestStart);
        return this.consumeSharedRead(key, existing, options.signal);
      }
      const requiredGeneration = existing.generation + 1;
      const queued = this.queued.get(key);
      if (queued && queued.generation >= requiredGeneration) {
        this.observeRead(queued, options.onRequestStart);
        return this.consumeSharedRead(key, queued, options.signal);
      }
      const predecessor = queued?.promise ?? existing.promise;
      return this.queueRead(key, predecessor, requiredGeneration, read, options);
    }
    // The active entry clears in its finally before reactions on its public
    // promise run. During that settlement gap a successor may already be
    // queued but not yet launched; every caller must join that exact successor
    // instead of bypassing it with a competing GET for the same generation.
    const queued = this.queued.get(key);
    if (queued && (!options.fresh || !queued.started)) {
      this.observeRead(queued, options.onRequestStart);
      return this.consumeSharedRead(key, queued, options.signal);
    }
    if (queued) {
      return this.queueRead(key, queued.promise, queued.generation + 1, read, options);
    }
    const generation = (this.generations.get(key) ?? 0) + 1;
    const entry = createSingleFlightReadEntry(generation, options.onRequestStart);
    const consumed = this.consumeSharedRead<T>(key, entry, options.signal);
    this.launchRead(key, entry, read);
    return consumed;
  }

  private queueRead<T>(
    key: string,
    predecessor: Promise<unknown>,
    generation: number,
    read: (signal: AbortSignal) => Promise<T>,
    options: GetSessionOptions,
  ): Promise<T> {
    const entry = createSingleFlightReadEntry(generation, options.onRequestStart);
    const consumed = this.consumeSharedRead<T>(key, entry, options.signal);
    this.queued.set(key, entry);
    const launch = () => this.launchRead(key, entry, read);
    void predecessor.then(launch, launch);
    const clear = () => {
      if (this.queued.get(key) !== entry) return;
      this.queued.delete(key);
      if (!this.active.has(key)) this.generations.delete(key);
    };
    void entry.promise.then(clear, clear);
    return consumed;
  }

  private launchRead<T>(
    key: string,
    entry: SingleFlightReadEntry,
    read: (signal: AbortSignal) => Promise<T>,
  ): void {
    if (entry.controller.signal.aborted) return;
    entry.started = true;
    this.generations.set(key, entry.generation);
    this.active.set(key, entry);
    try {
      entry.stamp = this.options.beginSharedRead?.();
    } catch {
      // Causal metadata cannot cancel or replace the selected network GET.
    }
    for (const listener of entry.listeners) {
      try {
        listener(entry.stamp);
      } catch {
        // Read metadata observers cannot cancel or replace the selected GET.
      }
    }
    entry.listeners.clear();
    const settle = () => {
      if (this.active.get(key) !== entry) return;
      this.active.delete(key);
      if (!this.queued.has(key)) this.generations.delete(key);
    };
    let request: Promise<T>;
    try {
      request = read(entry.controller.signal);
    } catch (error) {
      settle();
      entry.reject(error);
      return;
    }
    void request.then(
      (value) => {
        settle();
        entry.resolve(value);
      },
      (error: unknown) => {
        settle();
        entry.reject(error);
      },
    );
  }

  private consumeSharedRead<T>(
    key: string,
    entry: SingleFlightReadEntry,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    entry.consumers += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      entry.consumers -= 1;
      if (!signal?.aborted || entry.consumers > 0) return;
      const reason = signal.reason;
      entry.controller.abort(reason);
      if (this.active.get(key) === entry) this.active.delete(key);
      if (this.queued.get(key) === entry) this.queued.delete(key);
      if (!this.active.has(key) && !this.queued.has(key)) this.generations.delete(key);
      entry.reject(reason);
    };
    signal?.addEventListener("abort", release, { once: true });
    const consumed = awaitWithAbort(entry.promise as Promise<T>, signal);
    return consumed.finally(() => {
      signal?.removeEventListener("abort", release);
      release();
    });
  }

  private observeRead(
    entry: SingleFlightReadEntry,
    listener: ((readGeneration?: number) => void) | undefined,
  ): void {
    if (!listener) return;
    if (!entry.started) {
      entry.listeners.add(listener);
      return;
    }
    // Without a client-wide clock there is no launch-time identity to replay;
    // invoking the observer now would fabricate a causally later generation.
    if (entry.stamp === undefined) return;
    try {
      listener(entry.stamp);
    } catch {
      // Read metadata observers cannot cancel or replace the selected GET.
    }
  }

  /** The URL of an API path on this client's base (relative when the base is relative). */
  apiUrl(path: string): string {
    if (!path.startsWith("/")) throw new TypeError("API path must start with /");
    return `${this.baseUrl}${path}`;
  }

  /**
   * A client of the same class that adds `headers` to every request, keeping
   * this client's base URL, fetch, credentials, and actor attribution. Used to
   * scope a surface (for example an artifact viewer) to one host context.
   */
  withHeaders(headers: Readonly<Record<string, string>>): this {
    const extra = { ...headers };
    const base = this.options.headers;
    const Client = this.constructor as new (options: OpenGeniClientOptions) => this;
    const client = new Client({
      ...this.options,
      headers: () => ({
        ...(typeof base === "function" ? base() : base),
        ...extra,
      }),
    });
    if (this.externalActorHeader !== undefined) {
      client.externalActorHeader = this.externalActorHeader;
    }
    client.serviceInitiatorHeader = this.serviceInitiatorHeader;
    client.serviceContextHeader = this.serviceContextHeader;
    client.sessionResponse = this.sessionResponse;
    return client;
  }

  /**
   * Fetch an absolute URL under this client's base URL through its fetch and
   * headers. For transports the SDK builds itself (the editable-artifact live
   * transport), so host authentication stays in one place. A URL outside the
   * base is refused: credentials never leave the configured API.
   */
  async fetchApi(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const origin =
      typeof globalThis.location?.href === "string" ? globalThis.location.href : undefined;
    const base = new URL(this.baseUrl.endsWith("/") ? this.baseUrl : `${this.baseUrl}/`, origin);
    const target = new URL(input, base);
    if (target.origin !== base.origin || !`${target.pathname}/`.startsWith(base.pathname)) {
      throw new TypeError("fetchApi only reaches this client's API base URL");
    }
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(this.headers())) {
      if (!headers.has(name)) headers.set(name, value);
    }
    return (await this.fetchImpl(target.href, {
      ...init,
      headers,
    })) as Response;
  }

  protected headers(correlationId?: string): Record<string, string> {
    const extra =
      typeof this.options.headers === "function" ? this.options.headers() : this.options.headers;
    const headers: Record<string, string> = {
      ...(this.options.apiKey ? { Authorization: `Bearer ${this.options.apiKey}` } : {}),
      ...extra,
      ...(sdkVersion ? { [OPENGENI_SDK_VERSION_HEADER]: sdkVersion } : {}),
      [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
      ...(correlationId ? { [OPENGENI_CORRELATION_HEADER]: correlationId } : {}),
    };
    const headerNames = Object.keys(headers).map((key) => key.toLowerCase());
    const hasUser =
      this.externalActorHeader !== undefined || headerNames.includes("x-opengeni-external-actor");
    const hasService =
      this.serviceInitiatorHeader !== undefined ||
      headerNames.includes("x-opengeni-service-initiator") ||
      headerNames.includes("x-opengeni-service-context");
    if (hasUser && hasService)
      throw new Error("asUser and asService attribution headers are mutually exclusive");
    if (this.externalActorHeader) {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === "x-opengeni-external-actor") delete headers[key];
      }
      headers["x-opengeni-external-actor"] = this.externalActorHeader;
    }
    if (this.serviceInitiatorHeader !== undefined) {
      for (const key of Object.keys(headers)) {
        const name = key.toLowerCase();
        if (name === "x-opengeni-service-initiator" || name === "x-opengeni-service-context")
          delete headers[key];
      }
      headers["x-opengeni-service-initiator"] = this.serviceInitiatorHeader;
      if (this.serviceContextHeader !== undefined)
        headers["x-opengeni-service-context"] = this.serviceContextHeader;
    }
    return headers;
  }

  protected url(path: string, query: Record<string, string> = {}): string {
    const params = new URLSearchParams(query).toString();
    return `${this.baseUrl}${path}${params ? `?${params}` : ""}`;
  }

  /** Contract-checked JSON transport shared by opt-in typed SDK clients. */
  protected async requestSessionCommand<T>(
    method: string,
    path: string,
    body?: unknown,
    options: OpenGeniRequestOptions = {},
  ): Promise<T> {
    return await this.requestJson<T>(
      method,
      path,
      body,
      {},
      {
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? this.sessionCommandTimeoutMs,
      },
    );
  }

  /** Contract-checked JSON transport shared by opt-in typed SDK clients. */
  async requestJson<T>(
    method: string,
    path: string,
    body?: unknown,
    query: Record<string, string> = {},
    options: OpenGeniRequestOptions = {},
  ): Promise<T> {
    const correlationId = crypto.randomUUID();
    const abort = requestAbortSignal(options);
    try {
      const retryPolicy = isSafeReadMethod(method) ? this.readRetryPolicy : null;
      if (!retryPolicy) {
        return await this.requestJsonAttempt<T>(
          method,
          path,
          body,
          query,
          options,
          abort.signal,
          correlationId,
          null,
        );
      }
      // Safe reads only: a transient failure is retried quietly with jittered
      // backoff (or the server's Retry-After) inside a small total budget.
      const startedAt = Date.now();
      for (let retry = 1; ; retry += 1) {
        const attempt: ReadAttemptOutcome = {
          transportFailure: false,
          gatewayFailure: false,
          retryAfterMs: null,
        };
        try {
          return await this.requestJsonAttempt<T>(
            method,
            path,
            body,
            query,
            options,
            abort.signal,
            correlationId,
            attempt,
          );
        } catch (error) {
          // Only the transport itself or a real 502/503/504 response is
          // transient; a malformed success response is not retried.
          const transient =
            attempt.transportFailure || (attempt.gatewayFailure && isTransientRequestError(error));
          if (abort.signal?.aborted || !transient) throw error;
          const delay = readRetryDelayMs(
            retryPolicy,
            retry,
            Date.now() - startedAt,
            attempt.retryAfterMs,
          );
          if (delay === null) throw error;
          await abortableReadRetryDelay(delay, abort.signal);
        }
      }
    } finally {
      abort.dispose();
    }
  }

  private async requestJsonAttempt<T>(
    method: string,
    path: string,
    body: unknown,
    query: Record<string, string>,
    options: OpenGeniRequestOptions,
    signal: AbortSignal | undefined,
    correlationId: string,
    attempt: ReadAttemptOutcome | null,
  ): Promise<T> {
    if (signal?.aborted) {
      throw signal.reason ?? domException("Request aborted", "AbortError");
    }
    const headers = this.headers(correlationId);
    let response: FetchResponse;
    try {
      response = await awaitWithAbort(
        this.fetchImpl(this.url(path, query), {
          method,
          headers: {
            ...headers,
            Accept:
              this.sessionResponse === "chat" ? OPENGENI_SESSION_CHAT_ACCEPT : "application/json",
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          ...(signal ? { signal } : {}),
        }),
        signal,
      );
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (isMutationMethod(method)) {
        throw mutationTransportError(correlationId);
      }
      if (error instanceof TypeError && attempt) attempt.transportFailure = true;
      markTransportFailure(error);
      throw error;
    }
    assertApiContractResponse(response, this.apiContractStrict);
    try {
      if (!response.ok) {
        if (attempt && isTransientGatewayStatus(response.status)) {
          attempt.gatewayFailure = true;
          attempt.retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        }
        throw await awaitWithAbort(
          apiErrorFromResponse(response, { method, correlationId }),
          signal,
        );
      }
      if (options.responseType === "void") {
        await awaitWithAbort(cancelResponseBody(response, "discarding void API response"), signal);
        return undefined as T;
      }
      await awaitWithAbort(assertJsonResponse(response, { method, correlationId }), signal);
      const value = await awaitWithAbort(response.json(), signal);
      recordObservedSessionSequence(value, response.headers.get(SESSION_SEQUENCE_HEADER));
      return value as T;
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (error instanceof OpenGeniApiError) throw error;
      if (isMutationMethod(method)) {
        throw mutationTransportError(correlationId);
      }
      if (error instanceof TypeError && attempt) attempt.transportFailure = true;
      markTransportFailure(error);
      throw error;
    }
  }

  /** Authenticated, contract-checked response for bounded streaming downloads. */
  protected async requestResponse(
    method: string,
    path: string,
    query: Record<string, string> = {},
    options: OpenGeniRequestOptions & { accept?: string } = {},
  ): Promise<FetchResponse> {
    const correlationId = crypto.randomUUID();
    const headers = this.headers(correlationId);
    let response: FetchResponse;
    try {
      response = await this.fetchImpl(this.url(path, query), {
        method,
        headers: {
          ...headers,
          Accept: options.accept ?? "application/octet-stream",
        },
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if (isMutationMethod(method)) throw mutationTransportError(correlationId);
      throw error;
    }
    assertApiContractResponse(response, this.apiContractStrict);
    if (!response.ok) {
      throw await apiErrorFromResponse(response, { method, correlationId });
    }
    return response;
  }

  /** Contract-checked transport shared by opt-in typed SDK clients for 204 responses. */
  async requestVoid(method: string, path: string, body?: unknown): Promise<void> {
    const correlationId = crypto.randomUUID();
    const headers = this.headers(correlationId);
    let response: FetchResponse;
    try {
      response = await this.fetchImpl(this.url(path), {
        method,
        headers: {
          ...headers,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      if (isMutationMethod(method)) {
        throw mutationTransportError(correlationId);
      }
      throw error;
    }
    assertApiContractResponse(response, this.apiContractStrict);
    if (!response.ok) {
      throw await apiErrorFromResponse(response, { method, correlationId });
    }
  }
}

/** Access context, organization memberships and grants on the person's own resources. @internal */
class AccessApi extends ApiTransport {
  /**
   * The caller's subject, grants, defaults, and optional direct API-key authority.
   * `credential.effectiveWorkspacePermissions` expands workspace admin only for
   * legacy keys; explicit policies retain exactly their selected grants. Full
   * organization keys can provision shared workspaces, external members, and
   * `asUser` sessions; user requests additionally need live membership.
   * Organization-key scope excludes Personal workspaces. Neither key kind bypasses
   * session visibility or the explicit `secrets:read` permission requirement. Credential
   * metadata is omitted for `asUser`/external actors, humans, delegated tokens,
   * other caller contexts, and older servers.
   */
  async getAccessContext(): Promise<AccessContext> {
    return await this.requestJson<AccessContext>("GET", "/v1/access/me");
  }

  /** Active organization memberships proven by the current managed-human session. */
  async listOrganizationMemberships(): Promise<ListManagedOrganizationMembershipsResponse> {
    return await this.requestJson<ListManagedOrganizationMembershipsResponse>(
      "GET",
      "/v1/organization-memberships",
    );
  }

  /** Bounded owner-only personal-resource authority page for one exact resource kind. */
  async listUserResourceAuthorities(
    workspaceId: string,
    options: ListUserResourceAuthoritiesOptions,
  ): Promise<ListUserResourceAuthoritiesResponse> {
    const query = new URLSearchParams({
      scope: "user",
      resourceKind: options.resourceKind,
    });
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    return await this.requestJson<ListUserResourceAuthoritiesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/user-resource-authorities?${query.toString()}`,
    );
  }

  /**
   * Issue an exact-session or standing personal-resource grant. A person's
   * own subscription is turned on for their own turns in a workspace with a
   * standing `subscription_connection` grant there.
   */
  async issueUserResourceGrant(
    workspaceId: string,
    authorityId: string,
    request: IssueUserResourceGrantRequest,
  ): Promise<UserResourceGrantMutationResponse> {
    return await this.requestJson<UserResourceGrantMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/user-resource-authorities/${authorityId}/grants`,
      request,
    );
  }

  /** Revoke an owner grant through the exact workspace it targets. */
  async revokeUserResourceGrant(
    workspaceId: string,
    grantId: string,
  ): Promise<RevokeUserResourceGrantResponse> {
    return await this.requestJson<RevokeUserResourceGrantResponse>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/user-resource-authorities/grants/${grantId}?scope=user`,
    );
  }

  /**
   * "Where it works" for your own login, plan or machine: each workspace you
   * belong to in its organization, and whether it works there for your own
   * messages. Ask from any workspace where you can see it.
   */
  async getOwnResourceReach(
    workspaceId: string,
    resource: { resourceKind: OwnResourceReachKind; resourceId: string },
  ): Promise<OwnResourceReachResponse> {
    const query = new URLSearchParams({
      resourceKind: resource.resourceKind,
      resourceId: resource.resourceId,
    });
    return await this.requestJson<OwnResourceReachResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/own-resources/reach?${query.toString()}`,
    );
  }

  /** Turn your own login, plan or machine on or off for your own messages in one workspace. */
  async setOwnResourceReach(
    workspaceId: string,
    request: SetOwnResourceReachRequest,
  ): Promise<SetOwnResourceReachResponse> {
    return await this.requestJson<SetOwnResourceReachResponse>(
      "PUT",
      `/v1/workspaces/${workspaceId}/own-resources/reach`,
      request,
    );
  }

  /**
   * "My things": every one of your own logins, model plans and machines in
   * this workspace's organization, each with where it works.
   */
  async listOwnResources(workspaceId: string): Promise<OwnResourcesResponse> {
    return await this.requestJson<OwnResourcesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/own-resources`,
    );
  }
}

/** The signed-in person's account: consent, appearance, feedback, deletion and client configuration. @internal */
class AccountApi extends AccessApi {
  getAiProcessingConsent(): Promise<AiProcessingConsentResponse> {
    return this.requestJson("GET", "/v1/me/ai-processing-consent");
  }

  grantAiProcessingConsent(
    request: GrantAiProcessingConsentRequest,
  ): Promise<AiProcessingConsentResponse> {
    return this.requestJson("POST", "/v1/me/ai-processing-consent", request);
  }

  withdrawAiProcessingConsent(): Promise<AiProcessingConsentResponse> {
    return this.requestJson("DELETE", "/v1/me/ai-processing-consent");
  }

  /** The signed-in person's own appearance, the same on every device. */
  getAppearance(): Promise<AppearanceResponse> {
    return this.requestJson("GET", "/v1/me/appearance");
  }

  updateAppearance(request: UpdateAppearanceRequest): Promise<AppearanceResponse> {
    return this.requestJson("PUT", "/v1/me/appearance", request);
  }

  /**
   * The signed-in person's own model picker choice, the same in every
   * organization; null follows their organization's default. Workspace model
   * catalogs report the result as `newestModelVersionsOnly`.
   */
  getModelPickerPreferences(): Promise<ModelPickerPreferences> {
    return this.requestJson("GET", "/v1/me/model-picker");
  }

  /** Saves the person's own choice; null follows their organization's default again. */
  updateModelPickerPreferences(
    request: UpdateModelPickerPreferencesRequest,
  ): Promise<ModelPickerPreferences> {
    return this.requestJson("PUT", "/v1/me/model-picker", request);
  }

  /** Preview deletion for the signed-in person. API keys cannot call this. */
  async getAccountDeletion(options?: OpenGeniRequestOptions): Promise<AccountDeletionPreview> {
    return this.requestJson("GET", "/v1/me/account-deletion", undefined, {}, options);
  }

  /** Request erasure and immediately revoke the signed-in person's sessions. */
  async requestAccountDeletion(
    request: StartAccountDeletionRequest,
  ): Promise<StartAccountDeletionResponse> {
    return this.requestJson("POST", "/v1/me/account-deletion", request);
  }

  /** Submit general feedback or a session/turn rating. Retain the key when retrying. */
  async createFeedback(
    workspaceId: string,
    request: CreateFeedbackRequest,
  ): Promise<FeedbackSubmissionResponse> {
    return this.requestJson("POST", `/v1/workspaces/${workspaceId}/feedback`, request);
  }

  /** Only this principal's submissions. No session filter means general feedback only. */
  async listOwnFeedback(
    workspaceId: string,
    options: {
      sessionId?: string;
      limit?: number;
      includeTurns?: boolean;
    } = {},
  ): Promise<{ feedback: Feedback[] }> {
    const query = new URLSearchParams();
    if (options.sessionId) query.set("sessionId", options.sessionId);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.includeTurns !== undefined) query.set("includeTurns", String(options.includeTurns));
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/feedback${query.size ? `?${query}` : ""}`,
    );
  }

  /**
   * The deployment's public client bootstrap config: the host-exposed models
   * (provider-grouped in `models`, flat in `allowedModels` for back-compat),
   * reasoning efforts, MCP servers, file-upload limits, and how the client is
   * expected to authenticate. Drives a composer's model picker without prior
   * knowledge of the host setup; safe to call before any auth is established.
   * Authenticated calls resolve the caller's default workspace, or the exact
   * `workspaceId` option, using the same selection rules as fresh session create.
   */
  async getClientConfig(
    options: OpenGeniRequestOptions & { workspaceId?: string } = {},
  ): Promise<ClientConfig> {
    const config = await this.requestJson<ClientConfig>(
      "GET",
      "/v1/config/client",
      undefined,
      options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId },
      options,
    );
    if (this.apiContractStrict && config.apiContractRevision !== OPENGENI_API_CONTRACT_REVISION) {
      throw new OpenGeniApiContractMismatchError(
        OPENGENI_API_CONTRACT_REVISION,
        String(config.apiContractRevision || "(missing)"),
      );
    }
    return config;
  }
}

/** Agents, with their templates, revisions, chats and Slack availability, and automation and bot templates. @internal */
class AgentsApi extends AccountApi {
  // Templates saved in a workspace, for anyone in it to start an automation
  // from. Using one fills the automation form; nothing is created until the
  // automation is saved. Whoever saved one, or an admin, can change it.

  async listAutomationTemplates(workspaceId: string): Promise<WorkspaceAutomationTemplate[]> {
    const response = await this.requestJson<ListAutomationTemplatesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/automation-templates`,
    );
    return response.templates;
  }

  async createAutomationTemplate(
    workspaceId: string,
    request: CreateAutomationTemplateRequest,
  ): Promise<WorkspaceAutomationTemplate> {
    const response = await this.requestJson<AutomationTemplateResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/automation-templates`,
      request,
    );
    return response.template;
  }

  async updateAutomationTemplate(
    workspaceId: string,
    templateId: string,
    request: UpdateAutomationTemplateRequest,
  ): Promise<WorkspaceAutomationTemplate> {
    const response = await this.requestJson<AutomationTemplateResponse>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/automation-templates/${templateId}`,
      request,
    );
    return response.template;
  }

  async deleteAutomationTemplate(workspaceId: string, templateId: string): Promise<void> {
    await this.requestJson<unknown>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/automation-templates/${templateId}`,
    );
  }

  // A bot is a long-lived chat with a name, description and avatar. A bot
  // template is a saved starting point for one: starting from it opens a new
  // chat whose first message is the template's setup instructions. Whoever
  // saved one, or an admin, can change it.

  async listBotTemplates(workspaceId: string): Promise<WorkspaceBotTemplate[]> {
    const response = await this.requestJson<ListBotTemplatesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/bot-templates`,
    );
    return response.templates;
  }

  async getBotTemplate(workspaceId: string, templateId: string): Promise<WorkspaceBotTemplate> {
    const response = await this.requestJson<BotTemplateResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/bot-templates/${templateId}`,
    );
    return response.template;
  }

  async createBotTemplate(
    workspaceId: string,
    request: CreateBotTemplateRequest,
  ): Promise<WorkspaceBotTemplate> {
    const response = await this.requestJson<BotTemplateResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/bot-templates`,
      request,
    );
    return response.template;
  }

  async updateBotTemplate(
    workspaceId: string,
    templateId: string,
    request: UpdateBotTemplateRequest,
  ): Promise<WorkspaceBotTemplate> {
    const response = await this.requestJson<BotTemplateResponse>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/bot-templates/${templateId}`,
      request,
    );
    return response.template;
  }

  async deleteBotTemplate(workspaceId: string, templateId: string): Promise<void> {
    await this.requestJson<unknown>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/bot-templates/${templateId}`,
    );
  }

  // An agent is a name, icon and description, standing Instructions every one
  // of its chats follows, an optional First message the app puts in the
  // composer, and an optional Memory. It lives in one workspace, is Only me or
  // shared with that workspace, and can also be available in Slack. Bot
  // templates and Slack agents are agents too (same ids); their endpoints
  // keep working. Start a chat with one through `createSession({ agentId })`.
  // Console (organization) agents are separate: see `organizationAgents`.

  /**
   * The workspace's own agents (made in the app). Console (organization)
   * agents are not listed here: use
   * `organizationAgents(client, organizationId).list()` from
   * `@opengeni/sdk/organization-agents`, and name one with `agent` on
   * `createSession`.
   */
  async listAgents(
    workspaceId: string,
    options: { filter?: AgentListFilter } = {},
  ): Promise<AgentSummary[]> {
    const query = options.filter ? `?${new URLSearchParams({ filter: options.filter })}` : "";
    const response = await this.requestJson<ListAgentsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agents${query}`,
    );
    return response.agents;
  }

  /**
   * One of the workspace's own agents. For a Console (organization) agent use
   * `organizationAgents(client, organizationId).get(idOrKey)`.
   */
  async getAgent(workspaceId: string, agentId: string): Promise<Agent> {
    const response = await this.requestJson<AgentResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}`,
    );
    return response.agent;
  }

  async createAgent(workspaceId: string, request: CreateAgentRequest): Promise<Agent> {
    const response = await this.requestJson<AgentResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/agents`,
      request,
    );
    return response.agent;
  }

  /** Changes only what the request names, at `expectedVersion`. */
  async updateAgent(
    workspaceId: string,
    agentId: string,
    request: UpdateAgentRequest,
  ): Promise<Agent> {
    const response = await this.requestJson<AgentResponse>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}`,
      request,
    );
    return response.agent;
  }

  /** Ready-made agents people can add ("Add an agent"). */
  async listAgentTemplates(workspaceId: string): Promise<AgentTemplate[]> {
    const response = await this.requestJson<ListAgentTemplatesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agent-templates`,
    );
    return response.templates;
  }

  /**
   * A guided agent setup kept on its chat: the choice and its revision, and
   * the agent (and trigger) it turns on. 404 `agent_setup_not_found` for
   * any other chat.
   */
  async getAgentSetup(workspaceId: string, sessionId: string): Promise<AgentSetup> {
    const response = await this.requestJson<AgentSetupResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/sessions/${encodeURIComponent(sessionId)}/agent-setup`,
    );
    return response.setup;
  }

  /**
   * Saves a changed choice or plan at `expectedRevision`; a field left out is
   * kept. 409 `agent_setup_revision_conflict` when another view saved first.
   * Only the person who started the setup may.
   */
  async updateAgentSetup(
    workspaceId: string,
    sessionId: string,
    request: UpdateAgentSetupRequest,
  ): Promise<AgentSetup> {
    const response = await this.requestJson<AgentSetupResponse>(
      "PUT",
      `/v1/workspaces/${workspaceId}/sessions/${encodeURIComponent(sessionId)}/agent-setup`,
      request,
    );
    return response.setup;
  }

  /**
   * Turns a ready-made agent's setup on: its one agent and, when given, its
   * one trigger. Safe to call again, from any view.
   */
  async activateAgentSetup(
    workspaceId: string,
    sessionId: string,
    request: ActivateAgentSetupRequest,
  ): Promise<ActivateAgentSetupResponse> {
    return await this.requestJson<ActivateAgentSetupResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/sessions/${encodeURIComponent(sessionId)}/agent-setup/activate`,
      request,
    );
  }

  /** Add a ready-made agent. Its suggested triggers are not created. */
  async createAgentFromTemplate(
    workspaceId: string,
    templateKey: string,
    request: CreateAgentFromTemplateRequest = {},
  ): Promise<Agent> {
    const response = await this.requestJson<AgentResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/agent-templates/${encodeURIComponent(templateKey)}/agents`,
      request,
    );
    return response.agent;
  }

  /**
   * Readiness of a ready-made agent before it is added: each connection it
   * uses, whether the caller already has it on, whether they may connect it,
   * and what keeps it off, in words. `trigger` names the suggested trigger
   * that will be turned on (default: its first); a trigger on GitHub events
   * needs the workspace's GitHub App.
   */
  async getAgentTemplateReadiness(
    workspaceId: string,
    templateKey: string,
    options: { trigger?: string | undefined } = {},
  ): Promise<SetupReadiness> {
    const query = options.trigger ? `?trigger=${encodeURIComponent(options.trigger)}` : "";
    const response = await this.requestJson<SetupReadinessResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agent-templates/${encodeURIComponent(templateKey)}/readiness${query}`,
    );
    return response.readiness;
  }

  /**
   * Readiness of an agent for the caller. An agent added from a ready-made one
   * needs its required connections before a trigger can be turned on.
   */
  async getAgentReadiness(workspaceId: string, agentId: string): Promise<SetupReadiness> {
    const response = await this.requestJson<SetupReadinessResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}/readiness`,
    );
    return response.readiness;
  }

  /**
   * Asks the workspace's admins, in their inbox, to connect something a setup
   * needs ("Ask an admin" on the Enable page). `returnPath` is the Enable step
   * they open. Asking again never asks twice; `unavailable` means no admin
   * could be asked here, so share a link instead.
   */
  async requestSetupConnection(
    workspaceId: string,
    request: SetupConnectionRequest,
  ): Promise<SetupConnectionRequestResponse> {
    return await this.requestJson<SetupConnectionRequestResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/setup-connection-requests`,
      request,
    );
  }

  /**
   * The workspace's cloud identities an agent can choose in its Can use
   * (`cloudIdentities`), by name. Any member can read them.
   */
  async listAgentCloudIdentities(
    workspaceId: string,
  ): Promise<ListAgentCloudIdentitiesResponse["identities"]> {
    const response = await this.requestJson<ListAgentCloudIdentitiesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agents/cloud-identities`,
    );
    return response.identities;
  }

  /** Readiness of every agent the caller can see, read in one request (the Agents list). */
  async listAgentReadiness(workspaceId: string): Promise<AgentReadinessListResponse["agents"]> {
    const response = await this.requestJson<AgentReadinessListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agents/readiness`,
    );
    return response.agents;
  }

  /** Deletes the agent. Its chats stay and continue as ordinary chats. */
  async deleteAgent(workspaceId: string, agentId: string): Promise<DeleteAgentResponse> {
    return await this.requestJson<DeleteAgentResponse>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}`,
    );
  }

  /** Saved versions of the agent's Instructions and First message, newest first. */
  async listAgentRevisions(
    workspaceId: string,
    agentId: string,
    options: { cursor?: string; limit?: number } = {},
  ): Promise<ListAgentRevisionsResponse> {
    const query = new URLSearchParams();
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return await this.requestJson<ListAgentRevisionsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}/revisions${suffix}`,
    );
  }

  /** The agent's chats, newest first: the reader's own, or everyone's they can open. */
  async listAgentChats(
    workspaceId: string,
    agentId: string,
    options: {
      filter?: AgentChatsFilter;
      /** Only open chats that are with the agent itself: no Slack threads that only mentioned it, no cancelled chats. */
      direct?: boolean;
      cursor?: string;
      limit?: number;
    } = {},
  ): Promise<ListAgentChatsResponse> {
    const query = new URLSearchParams();
    if (options.filter) query.set("filter", options.filter);
    if (options.direct) query.set("direct", "true");
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return await this.requestJson<ListAgentChatsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}/chats${suffix}`,
    );
  }

  /** The linked Slack workspaces, how the agent is available in each, or why it isn't. */
  async listAgentSlackInstalls(
    workspaceId: string,
    agentId: string,
  ): Promise<ListAgentSlackInstallsResponse> {
    return await this.requestJson<ListAgentSlackInstallsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}/slack`,
    );
  }

  /** Change how a shared agent is available in one Slack workspace (open use). */
  async putAgentSlackAvailability(
    workspaceId: string,
    agentId: string,
    connectionId: string,
    request: PutAgentSlackAvailabilityRequest = {},
  ): Promise<AgentSlackAvailabilityResponse> {
    return await this.requestJson<AgentSlackAvailabilityResponse>(
      "PUT",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}/slack/${encodeURIComponent(connectionId)}`,
      request,
    );
  }

  /**
   * @deprecated A shared agent is available in every linked Slack workspace, so
   * this answers 409 `agent_slack_always_available`. Make the agent Only me
   * (`updateAgent`) to take it out of Slack.
   */
  async deleteAgentSlackAvailability(
    workspaceId: string,
    agentId: string,
    connectionId: string,
  ): Promise<AgentSlackAvailabilityResponse> {
    return await this.requestJson<AgentSlackAvailabilityResponse>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}/slack/${encodeURIComponent(connectionId)}`,
    );
  }

  /** Slack channels the Opengeni app is in, where the agent can be introduced. */
  async listAgentSlackChannels(
    workspaceId: string,
    agentId: string,
    connectionId: string,
    cursor?: string,
  ): Promise<AgentSlackChannelListResponse> {
    const query = cursor ? `?${new URLSearchParams({ cursor })}` : "";
    return await this.requestJson<AgentSlackChannelListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}/slack/${encodeURIComponent(connectionId)}/channels${query}`,
    );
  }

  /** Post a short intro of the agent, under its name, in each chosen channel. */
  async postAgentSlackIntro(
    workspaceId: string,
    agentId: string,
    connectionId: string,
    request: AgentSlackIntroRequest,
  ): Promise<AgentSlackIntroResponse> {
    return await this.requestJson<AgentSlackIntroResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/agents/${encodeURIComponent(agentId)}/slack/${encodeURIComponent(connectionId)}/intro`,
      request,
    );
  }
}

/** Workspace, organization and personal API keys, and organization service accounts. @internal */
class ApiKeysApi extends AgentsApi {
  async listApiKeys(workspaceId: string): Promise<ApiKey[]> {
    const response = await this.requestJson<ListApiKeysResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/api-keys`,
    );
    return response.apiKeys;
  }

  /** The returned `token` is shown once; only its prefix is stored. */
  async createApiKey(
    workspaceId: string,
    request: CreateApiKeyRequest,
  ): Promise<CreateApiKeyResponse> {
    return await this.requestJson<CreateApiKeyResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/api-keys`,
      request,
    );
  }

  /** Revoke an API key. Returns the revoked key. */
  async deleteApiKey(workspaceId: string, apiKeyId: string): Promise<ApiKey> {
    return await this.requestJson<ApiKey>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/api-keys/${apiKeyId}`,
    );
  }

  async listOrganizationApiKeys(organizationId: string): Promise<ApiKey[]> {
    const response = await this.requestJson<ListApiKeysResponse>(
      "GET",
      `/v1/organizations/${organizationId}/api-keys`,
    );
    return response.apiKeys;
  }

  /**
   * The returned `token` is shown once; only its prefix is stored. The key
   * can't get permissions the caller doesn't hold wherever it reaches (403
   * naming them); the owner and organization keys keep their own limits.
   */
  async createOrganizationApiKey(
    organizationId: string,
    request: CreateOrganizationApiKeyRequest,
  ): Promise<CreateApiKeyResponse> {
    return await this.requestJson<CreateApiKeyResponse>(
      "POST",
      `/v1/organizations/${organizationId}/api-keys`,
      request,
    );
  }

  /** Revoke an organization-scoped API key. Returns the revoked key. */
  async deleteOrganizationApiKey(organizationId: string, apiKeyId: string): Promise<ApiKey> {
    return await this.requestJson<ApiKey>(
      "DELETE",
      `/v1/organizations/${organizationId}/api-keys/${apiKeyId}`,
    );
  }

  /**
   * Keys that act as the person who created them, with their live access in
   * this organization capped by each key's access setting. Everyone sees their
   * own; owners and admins see everyone's.
   */
  async listPersonalApiKeys(organizationId: string): Promise<ListPersonalApiKeysResponse> {
    return await this.requestJson<ListPersonalApiKeysResponse>(
      "GET",
      `/v1/organizations/${organizationId}/personal-api-keys`,
    );
  }

  /** Create a key that acts as you. The token is returned once. */
  async createPersonalApiKey(
    organizationId: string,
    request: CreatePersonalApiKeyRequest,
  ): Promise<CreatePersonalApiKeyResponse> {
    return await this.requestJson<CreatePersonalApiKeyResponse>(
      "POST",
      `/v1/organizations/${organizationId}/personal-api-keys`,
      request,
    );
  }

  /** Revoke a personal key: its next request is refused. Its person, or an admin. */
  async revokePersonalApiKey(organizationId: string, apiKeyId: string): Promise<void> {
    // JSON even without fields: the route admits browsers only as same-origin JSON.
    await this.requestVoid(
      "DELETE",
      `/v1/organizations/${organizationId}/personal-api-keys/${apiKeyId}`,
      {},
    );
  }

  /** Service accounts: organization identities with no person behind them. */
  async listOrganizationServiceAccounts(
    organizationId: string,
  ): Promise<ListOrganizationServiceAccountsResponse> {
    return await this.requestJson<ListOrganizationServiceAccountsResponse>(
      "GET",
      `/v1/organizations/${organizationId}/service-accounts`,
    );
  }

  async getOrganizationServiceAccount(
    organizationId: string,
    serviceAccountId: string,
  ): Promise<OrganizationServiceAccount> {
    return await this.requestJson<OrganizationServiceAccount>(
      "GET",
      `/v1/organizations/${organizationId}/service-accounts/${serviceAccountId}`,
    );
  }

  /** Create a service account; give it keys with `createOrganizationApiKey({ serviceAccountId })`. */
  async createOrganizationServiceAccount(
    organizationId: string,
    request: CreateOrganizationServiceAccountRequest,
  ): Promise<OrganizationServiceAccount> {
    return await this.requestJson<OrganizationServiceAccount>(
      "POST",
      `/v1/organizations/${organizationId}/service-accounts`,
      request,
    );
  }

  /** Rename it or change its role; making it a member narrows its keys at once. */
  async updateOrganizationServiceAccount(
    organizationId: string,
    serviceAccountId: string,
    request: UpdateOrganizationServiceAccountRequest,
  ): Promise<OrganizationServiceAccount> {
    return await this.requestJson<OrganizationServiceAccount>(
      "PATCH",
      `/v1/organizations/${organizationId}/service-accounts/${serviceAccountId}`,
      request,
    );
  }

  /** Delete a service account; every key it holds is revoked at once. */
  async deleteOrganizationServiceAccount(
    organizationId: string,
    serviceAccountId: string,
  ): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/organizations/${organizationId}/service-accounts/${serviceAccountId}`,
    );
  }
}

/** Background commands of a session or a workspace. @internal */
class BackgroundCommandsApi extends ApiKeysApi {
  /** Running and stopping commands only; settled results remain in session history. */
  async listSessionBackgroundCommands(
    workspaceId: string,
    sessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<SessionBackgroundCommandListResponse> {
    return await this.requestJson<SessionBackgroundCommandListResponse>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/background-commands`,
      undefined,
      {},
      options,
    );
  }

  /** @internal Console-only workspace projection; cancellation uses the ordinary session path. */
  async listWorkspaceBackgroundCommands(
    workspaceId: string,
    options: OpenGeniRequestOptions & { cursor?: string } = {},
  ): Promise<WorkspaceBackgroundCommandListResponse> {
    const response = await this.requestJson<WorkspaceBackgroundCommandListResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/sessions`,
      undefined,
      {
        view: "running_commands",
        ...(options.cursor ? { cursor: options.cursor } : {}),
      },
      options,
    );
    // An older server ignores the view and returns ordinary sessions. Never
    // present that incompatible response as a plausible empty command list.
    if (!response || !Array.isArray(response.commands) || !("nextCursor" in response))
      throw new Error("This server does not support the workspace running commands view.");
    return response;
  }

  async cancelSessionBackgroundCommand(
    workspaceId: string,
    sessionId: string,
    commandId: string,
  ): Promise<CancelSessionBackgroundCommandResult> {
    return await this.requestJson<CancelSessionBackgroundCommandResult>(
      "DELETE",
      `${sessionPath(workspaceId, sessionId)}/background-commands/${commandId}`,
    );
  }
}

/** Balance, usage, plans, checkout, receipts and credit notifications. @internal */
class BillingApi extends BackgroundCommandsApi {
  async getBillingAlertSettings(
    options: { accountId?: string } = {},
  ): Promise<BillingAlertSettings> {
    return this.requestJson("GET", "/v1/billing/alerts", undefined, options);
  }

  async updateBillingAlertSettings(
    request: UpdateBillingAlertSettingsRequest,
  ): Promise<BillingAlertSettings> {
    return this.requestJson("PUT", "/v1/billing/alerts", request);
  }

  async listBillingCreditNotifications(
    options: { accountId?: string } = {},
  ): Promise<ListBillingCreditNotificationsResponse> {
    return this.requestJson("GET", "/v1/billing/notifications", undefined, options);
  }

  /** Credits spent per UTC day (at most 31), counted like spending notices count them. */
  async getBillingCreditDailySpend(
    options: { accountId?: string; from: string; to: string; hourEndingAt?: string },
    requestOptions: OpenGeniRequestOptions = {},
  ): Promise<BillingCreditDailySpend> {
    return await this.requestJson(
      "GET",
      "/v1/billing/credit-spend",
      undefined,
      {
        ...(options.accountId !== undefined ? { accountId: options.accountId } : {}),
        from: options.from,
        to: options.to,
        ...(options.hourEndingAt !== undefined ? { hourEndingAt: options.hourEndingAt } : {}),
      },
      requestOptions,
    );
  }

  async markBillingCreditNotificationRead(
    notificationId: string,
    options: { accountId?: string } = {},
  ): Promise<{ ok: boolean }> {
    return this.requestJson(
      "POST",
      `/v1/billing/notifications/${encodeURIComponent(notificationId)}/read`,
      undefined,
      options,
    );
  }

  /** Dismisses the notice for the signed-in person, with earlier notices of its kind and the earlier blocking notices it resolved. */
  async dismissBillingCreditNotification(
    notificationId: string,
    options: { accountId?: string } = {},
  ): Promise<{ ok: boolean }> {
    return this.requestJson(
      "POST",
      `/v1/billing/notifications/${encodeURIComponent(notificationId)}/dismiss`,
      undefined,
      options,
    );
  }

  async getBilling(options: { accountId?: string } = {}): Promise<BillingSummary> {
    return await this.requestJson<BillingSummary>("GET", "/v1/billing", undefined, {
      ...(options.accountId !== undefined ? { accountId: options.accountId } : {}),
    });
  }

  async getOrganizationUsageSummary(
    options: {
      accountId: string;
      period?: import("@opengeni/contracts").OrganizationUsagePeriod;
    },
    requestOptions: OpenGeniRequestOptions = {},
  ): Promise<import("@opengeni/contracts").OrganizationUsageSummary> {
    return await this.requestJson(
      "GET",
      "/v1/billing/usage-summary",
      undefined,
      {
        accountId: options.accountId,
        period: options.period ?? "month",
      },
      requestOptions,
    );
  }

  async getOrganizationModelUsage(
    options: {
      accountId: string;
      period?: import("@opengeni/contracts").OrganizationUsagePeriod;
      afterWorkspaceId?: string;
    },
    requestOptions: OpenGeniRequestOptions = {},
  ): Promise<import("@opengeni/contracts/organization-model-usage").OrganizationModelUsage> {
    return await this.requestJson(
      "GET",
      "/v1/billing/usage-models",
      undefined,
      {
        accountId: options.accountId,
        period: options.period ?? "month",
        ...(options.afterWorkspaceId ? { afterWorkspaceId: options.afterWorkspaceId } : {}),
      },
      requestOptions,
    );
  }

  async getOrganizationUsageWorkspacePage(
    options: {
      accountId: string;
      period?: import("@opengeni/contracts").OrganizationUsagePeriod;
      until: string;
      afterWorkspaceId?: string;
    },
    requestOptions: OpenGeniRequestOptions = {},
  ): Promise<import("@opengeni/contracts").OrganizationUsageWorkspacePage> {
    return await this.requestJson(
      "GET",
      "/v1/billing/usage-workspaces",
      undefined,
      {
        accountId: options.accountId,
        period: options.period ?? "month",
        until: options.until,
        ...(options.afterWorkspaceId ? { afterWorkspaceId: options.afterWorkspaceId } : {}),
      },
      requestOptions,
    );
  }

  async getBillingUsage(
    options: { accountId?: string; workspaceId?: string } = {},
  ): Promise<BillingUsageResponse> {
    return await this.requestJson<BillingUsageResponse>("GET", "/v1/billing/usage", undefined, {
      ...(options.accountId !== undefined ? { accountId: options.accountId } : {}),
      ...(options.workspaceId !== undefined ? { workspaceId: options.workspaceId } : {}),
    });
  }

  async getBillingEntitlements(
    options: { accountId?: string } = {},
  ): Promise<BillingEntitlementsResponse> {
    return await this.requestJson<BillingEntitlementsResponse>(
      "GET",
      "/v1/billing/entitlements",
      undefined,
      {
        ...(options.accountId !== undefined ? { accountId: options.accountId } : {}),
      },
    );
  }

  /** Start a Stripe checkout for prepaid credits. */
  async createBillingCheckout(request: CreateCheckoutRequest): Promise<CreateCheckoutResponse> {
    return await this.requestJson<CreateCheckoutResponse>("POST", "/v1/billing/checkout", request);
  }

  /**
   * Where one checkout stands, and whether its credits reached the balance.
   * Poll it after the customer returns from Stripe Checkout.
   */
  async getBillingCheckout(
    checkoutSessionId: string,
    options: { accountId?: string; signal?: AbortSignal } = {},
  ): Promise<BillingCheckoutStatus> {
    return await this.requestJson(
      "GET",
      `/v1/billing/checkout/${encodeURIComponent(checkoutSessionId)}`,
      undefined,
      {
        ...(options.accountId !== undefined ? { accountId: options.accountId } : {}),
      },
      options.signal ? { signal: options.signal } : {},
    );
  }

  /** Open Stripe's hosted portal for invoices and payment information. */
  async createBillingPortalSession(
    request: CreateBillingPortalRequest = {},
  ): Promise<CreateBillingPortalResponse> {
    return await this.requestJson<CreateBillingPortalResponse>(
      "POST",
      "/v1/billing/portal",
      request,
    );
  }

  /**
   * The organization's payments, newest first, each with its Stripe receipt or
   * invoice: plan invoices, credit purchases and automatic top-ups. Pass the
   * returned nextCursor to read older payments.
   */
  async listBillingReceipts(
    query: ListBillingReceiptsQuery = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<ListBillingReceiptsResponse> {
    return await this.requestJson<ListBillingReceiptsResponse>(
      "GET",
      "/v1/billing/receipts",
      undefined,
      {
        ...(query.accountId !== undefined ? { accountId: query.accountId } : {}),
        ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
        ...(query.limit !== undefined ? { limit: String(query.limit) } : {}),
      },
      options.signal ? { signal: options.signal } : {},
    );
  }

  /** Current runtime catalog, USD prices, self-service availability and plan balance. */
  async getBillingSubscriptionPlans(
    options: { accountId?: string } = {},
  ): Promise<BillingSubscriptionCatalog> {
    return await this.requestJson("GET", "/v1/billing/subscription/plans", undefined, options);
  }

  async getBillingAutoTopUp(
    options: { accountId?: string } = {},
  ): Promise<BillingAutoTopUpSettings> {
    return await this.requestJson("GET", "/v1/billing/auto-top-up", undefined, options);
  }

  /** Owner-only. enabled:true explicitly consents to recurring off-session threshold charges. */
  async updateBillingAutoTopUp(
    request: UpdateBillingAutoTopUpRequest,
  ): Promise<BillingAutoTopUpSettings> {
    return await this.requestJson("PUT", "/v1/billing/auto-top-up", request);
  }

  async createBillingAutoTopUpSetupSession(
    request: CreateBillingAutoTopUpSetupSessionRequest,
  ): Promise<CreateBillingAutoTopUpSetupSessionResponse> {
    return await this.requestJson("POST", "/v1/billing/auto-top-up/setup", request);
  }

  /** Whether the organization needs a verified card for sandboxes and Free credit. */
  async getBillingCardVerification(
    options: { accountId?: string } = {},
  ): Promise<BillingCardVerificationStatus> {
    return await this.requestJson("GET", "/v1/billing/card-verification", undefined, options);
  }

  /** Owner-only. A Stripe Checkout session that saves and verifies a card; no charge. */
  async createBillingCardVerificationSession(
    request: CreateBillingCardVerificationSessionRequest,
  ): Promise<CreateBillingCardVerificationSessionResponse> {
    return await this.requestJson("POST", "/v1/billing/card-verification/setup", request);
  }

  /** Records the card of a completed card verification checkout session. */
  async confirmBillingCardVerification(
    request: ConfirmBillingCardVerificationRequest,
  ): Promise<BillingCardVerificationStatus> {
    return await this.requestJson("POST", "/v1/billing/card-verification/confirm", request);
  }

  async createSubscriptionCheckout(
    request: CreateSubscriptionCheckoutRequest,
  ): Promise<CreateSubscriptionCheckoutResponse> {
    return await this.requestJson("POST", "/v1/billing/subscription/checkout", request);
  }

  /** Charge immediately, reset the monthly anchor and replace plan credit after payment. */
  async upgradeBillingSubscription(
    request: ChangeBillingSubscriptionRequest,
  ): Promise<BillingSubscriptionChange> {
    return await this.requestJson("POST", "/v1/billing/subscription/upgrade", request);
  }

  /** Schedule a lower-priced plan at the end of the already-paid period. */
  async changeBillingSubscription(
    request: ChangeBillingSubscriptionRequest,
  ): Promise<BillingSubscriptionChange> {
    return await this.requestJson("POST", "/v1/billing/subscription/change", request);
  }

  async cancelBillingSubscription(
    request: CancelBillingSubscriptionRequest,
  ): Promise<BillingSubscriptionChange> {
    return await this.requestJson("POST", "/v1/billing/subscription/cancel", request);
  }

  async createSubscriptionPortalSession(
    request: CreateBillingPortalRequest = {},
  ): Promise<CreateBillingPortalResponse> {
    return await this.requestJson("POST", "/v1/billing/subscription/portal", request);
  }
}

/** Network routes, site sign-ins, sign-in runs and requests for a person to step in. @internal */
class BrowserAccessApi extends BillingApi {
  async listNetworkRoutes(
    workspaceId: string,
    options: NetworkRouteListOptions = {},
  ): Promise<NetworkRouteListResponse> {
    return await this.requestJson<NetworkRouteListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/network-routes`,
      undefined,
      options.includeArchived ? { includeArchived: "true" } : {},
      options,
    );
  }

  async getNetworkRoute(
    workspaceId: string,
    networkRouteId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<NetworkRoute> {
    return await this.requestJson<NetworkRoute>(
      "GET",
      `/v1/workspaces/${workspaceId}/network-routes/${encodeURIComponent(networkRouteId)}`,
      undefined,
      {},
      options,
    );
  }

  async createNetworkRoute(
    workspaceId: string,
    request: CreateNetworkRouteRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<NetworkRouteMutationResponse> {
    return await this.requestJson<NetworkRouteMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/network-routes`,
      request,
      {},
      options,
    );
  }

  async updateNetworkRoute(
    workspaceId: string,
    networkRouteId: string,
    request: UpdateNetworkRouteRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<NetworkRouteMutationResponse> {
    return await this.requestJson<NetworkRouteMutationResponse>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/network-routes/${encodeURIComponent(networkRouteId)}`,
      request,
      {},
      options,
    );
  }

  async listSiteAuthConnections(
    workspaceId: string,
    options: SiteAuthConnectionListOptions = {},
  ): Promise<SiteAuthConnectionListResponse> {
    return await this.requestJson<SiteAuthConnectionListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/site-auth-connections`,
      undefined,
      options.includeArchived ? { includeArchived: "true" } : {},
      options,
    );
  }

  async getSiteAuthConnection(
    workspaceId: string,
    siteAuthConnectionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<SiteAuthConnection> {
    return await this.requestJson<SiteAuthConnection>(
      "GET",
      `/v1/workspaces/${workspaceId}/site-auth-connections/${encodeURIComponent(siteAuthConnectionId)}`,
      undefined,
      {},
      options,
    );
  }

  async createSiteAuthConnection(
    workspaceId: string,
    request: CreateSiteAuthConnectionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<SiteAuthConnectionMutationResponse> {
    return await this.requestJson<SiteAuthConnectionMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/site-auth-connections`,
      request,
      {},
      options,
    );
  }

  async updateSiteAuthConnection(
    workspaceId: string,
    siteAuthConnectionId: string,
    request: UpdateSiteAuthConnectionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<SiteAuthConnectionMutationResponse> {
    return await this.requestJson<SiteAuthConnectionMutationResponse>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/site-auth-connections/${encodeURIComponent(siteAuthConnectionId)}`,
      request,
      {},
      options,
    );
  }

  async listAuthRuns(
    workspaceId: string,
    options: AuthRunListOptions = {},
  ): Promise<AuthRunListResponse> {
    return await this.requestJson<AuthRunListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/auth-runs`,
      undefined,
      {
        ...(options.browserSessionId ? { browserSessionId: options.browserSessionId } : {}),
        ...(options.siteAuthConnectionId
          ? { siteAuthConnectionId: options.siteAuthConnectionId }
          : {}),
        ...(options.includeSettled ? { includeSettled: "true" } : {}),
      },
      options,
    );
  }

  async getAuthRun(
    workspaceId: string,
    authRunId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<AuthRun> {
    return await this.requestJson<AuthRun>(
      "GET",
      `/v1/workspaces/${workspaceId}/auth-runs/${encodeURIComponent(authRunId)}`,
      undefined,
      {},
      options,
    );
  }

  async startBrowserAuthRun(
    workspaceId: string,
    browserSessionId: string,
    request: StartAuthRunRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<AuthRunMutationResponse> {
    return await this.requestJson<AuthRunMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/auth-runs`,
      request,
      {},
      options,
    );
  }

  async reportBrowserAuthRun(
    workspaceId: string,
    browserSessionId: string,
    authRunId: string,
    request: ReportAuthRunRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<AuthRunMutationResponse> {
    return await this.requestJson<AuthRunMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/auth-runs/${encodeURIComponent(authRunId)}/report`,
      request,
      {},
      options,
    );
  }

  async advanceExternalBrowserAuthRun(
    workspaceId: string,
    browserSessionId: string,
    authRunId: string,
    request: ExternalAuthRunRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ExternalAuthRunResponse> {
    return await this.requestJson<ExternalAuthRunResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/auth-runs/${encodeURIComponent(authRunId)}/external-auth`,
      request,
      {},
      options,
    );
  }

  async openExternalBrowserAuthFlow(
    workspaceId: string,
    browserSessionId: string,
    authRunId: string,
    request: ExternalAuthInteractiveRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ExternalAuthInteractiveResponse> {
    return await this.requestJson<ExternalAuthInteractiveResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/auth-runs/${encodeURIComponent(authRunId)}/external-auth/interactive`,
      request,
      {},
      options,
    );
  }

  async verifyBrowserAuthRun(
    workspaceId: string,
    browserSessionId: string,
    authRunId: string,
    request: VerifyAuthRunRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<AuthRunMutationResponse> {
    return await this.requestJson<AuthRunMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/auth-runs/${encodeURIComponent(authRunId)}/verify`,
      request,
      {},
      options,
    );
  }

  async listInteractionInterventions(
    workspaceId: string,
    options: InteractionInterventionListOptions = {},
  ): Promise<InteractionInterventionListResponse> {
    return await this.requestJson<InteractionInterventionListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/interaction-interventions`,
      undefined,
      {
        ...(options.resourceKind ? { resourceKind: options.resourceKind } : {}),
        ...(options.resourceId ? { resourceId: options.resourceId } : {}),
        ...(options.includeSettled ? { includeSettled: "true" } : {}),
      },
      options,
    );
  }

  async getInteractionIntervention(
    workspaceId: string,
    interventionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<InteractionIntervention> {
    return await this.requestJson<InteractionIntervention>(
      "GET",
      `/v1/workspaces/${workspaceId}/interaction-interventions/${encodeURIComponent(interventionId)}`,
      undefined,
      {},
      options,
    );
  }

  async createInteractionIntervention(
    workspaceId: string,
    request: CreateInteractionInterventionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<InteractionInterventionMutationResponse> {
    return await this.requestJson<InteractionInterventionMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/interaction-interventions`,
      request,
      {},
      options,
    );
  }

  async resolveInteractionIntervention(
    workspaceId: string,
    interventionId: string,
    request: ResolveInteractionInterventionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<InteractionInterventionMutationResponse> {
    return await this.requestJson<InteractionInterventionMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/interaction-interventions/${encodeURIComponent(interventionId)}/resolve`,
      request,
      {},
      options,
    );
  }
}

/** Browser identities, sessions, targets, downloads and recordings. @internal */
class BrowsersApi extends BrowserAccessApi {
  async listAttachedBrowsers(
    workspaceId: string,
    options: AttachedBrowserDeviceListOptions = {},
  ): Promise<AttachedBrowserDeviceListResponse> {
    return await this.requestJson<AttachedBrowserDeviceListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/attached-browsers`,
      undefined,
      options.includeDisconnected ? { includeDisconnected: "true" } : {},
      options,
    );
  }

  async getAttachedBrowser(
    workspaceId: string,
    deviceId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<AttachedBrowserDevice> {
    return await this.requestJson<AttachedBrowserDevice>(
      "GET",
      `/v1/workspaces/${workspaceId}/attached-browsers/${encodeURIComponent(deviceId)}`,
      undefined,
      {},
      options,
    );
  }

  async listBrowserIdentities(
    workspaceId: string,
    options: BrowserIdentityListOptions = {},
  ): Promise<BrowserIdentityListResponse> {
    return await this.requestJson<BrowserIdentityListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-identities`,
      undefined,
      options.includeArchived ? { includeArchived: "true" } : {},
      options,
    );
  }

  async getBrowserIdentity(
    workspaceId: string,
    identityId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserIdentity> {
    return await this.requestJson<BrowserIdentity>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-identities/${encodeURIComponent(identityId)}`,
      undefined,
      {},
      options,
    );
  }

  async createBrowserIdentity(
    workspaceId: string,
    request: CreateBrowserIdentityRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserIdentityMutationResponse> {
    return await this.requestJson<BrowserIdentityMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-identities`,
      request,
      {},
      options,
    );
  }

  async updateBrowserIdentity(
    workspaceId: string,
    identityId: string,
    request: UpdateBrowserIdentityRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserIdentityMutationResponse> {
    return await this.requestJson<BrowserIdentityMutationResponse>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/browser-identities/${encodeURIComponent(identityId)}`,
      request,
      {},
      options,
    );
  }

  async listBrowserRevisions(
    workspaceId: string,
    identityId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserRevisionListResponse> {
    return await this.requestJson<BrowserRevisionListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-identities/${encodeURIComponent(identityId)}/revisions`,
      undefined,
      {},
      options,
    );
  }

  /** Workspace-wide BrowserSession inventory. Associations express relevance,
   *  not access: peers and child agents intentionally remain discoverable. */
  async listBrowserSessions(
    workspaceId: string,
    options: OpenGeniRequestOptions | InteractionSessionListOptions = {},
  ): Promise<BrowserSessionListResponse> {
    const { query, request } = interactionSessionListQuery(options);
    return await this.requestJson<BrowserSessionListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions`,
      undefined,
      query,
      request,
    );
  }

  async getBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSession> {
    return await this.requestJson<BrowserSession>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}`,
      undefined,
      {},
      options,
    );
  }

  async readBrowserClipboard(
    workspaceId: string,
    browserSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserClipboard> {
    return await this.requestJson<BrowserClipboard>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/clipboard`,
      undefined,
      {},
      options,
    );
  }

  async listBrowserDownloads(
    workspaceId: string,
    browserSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserDownloadListResponse> {
    return await this.requestJson<BrowserDownloadListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/downloads`,
      undefined,
      {},
      options,
    );
  }

  async getBrowserDownload(
    workspaceId: string,
    browserSessionId: string,
    downloadId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserDownload> {
    return await this.requestJson<BrowserDownload>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/downloads/${encodeURIComponent(downloadId)}`,
      undefined,
      {},
      options,
    );
  }

  /** Save exact download bytes to the source workspace. Slow exports are
   * polled with the same operationId; only the final materialized receipt is
   * returned. Aborting stops waiting, not the controller's running upload. */
  async saveBrowserDownload(
    workspaceId: string,
    browserSessionId: string,
    downloadId: string,
    request: BrowserDownloadSaveRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserDownloadSaveResponse> {
    for (;;) {
      const response = await this.requestJson<
        BrowserDownloadSaveResponse | BrowserDownloadSaveProgress
      >(
        "POST",
        `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/downloads/${encodeURIComponent(downloadId)}/save`,
        request,
        { respondAsync: "true" },
        options,
      );
      if (!("state" in response)) return response;
      if (response.operationId !== request.operationId || response.downloadId !== downloadId) {
        throw new Error("Browser download save returned another operation binding");
      }
      await abortableReadRetryDelay(response.retryAfterMs, options.signal);
    }
  }

  /** One bounded step of saving a download: the receipt once the save has
   * finished, else its progress. The step waits up to `waitMs` in total
   * (at most 90 seconds, the default; at most 45 seconds of it on the
   * export from the browser). With `joinRunning`, a save of the same request
   * still running under another operation id is followed instead of starting
   * a second one; the result then names that operation, so the next step
   * passes its id. */
  async saveBrowserDownloadStep(
    workspaceId: string,
    browserSessionId: string,
    downloadId: string,
    request: BrowserDownloadSaveRequest,
    options: OpenGeniRequestOptions & { joinRunning?: boolean; waitMs?: number } = {},
  ): Promise<BrowserDownloadSaveResponse | BrowserDownloadSaveProgress> {
    const { joinRunning, waitMs, ...requestOptions } = options;
    const response = await this.requestJson<
      BrowserDownloadSaveResponse | BrowserDownloadSaveProgress
    >(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/downloads/${encodeURIComponent(downloadId)}/save`,
      request,
      {
        respondAsync: "true",
        ...(joinRunning ? { joinRunning: "true" } : {}),
        ...(waitMs !== undefined ? { waitMs: String(Math.max(0, Math.round(waitMs))) } : {}),
      },
      requestOptions,
    );
    const responseDownloadId = "state" in response ? response.downloadId : response.download.id;
    if (
      responseDownloadId !== downloadId ||
      (!joinRunning && response.operationId !== request.operationId)
    ) {
      throw new Error("Browser download save returned another operation binding");
    }
    return response;
  }

  /** Starts recording one tab of a browser session as a video. The recording
   * follows the agent to other tabs it acts on, opens or selects. */
  async startBrowserRecording(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserRecordingSummary> {
    return await this.requestJson<BrowserRecordingSummary>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/recordings`,
      { targetId },
      {},
      options,
    );
  }

  async getBrowserRecording(
    workspaceId: string,
    browserSessionId: string,
    recordingId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserRecordingSummary> {
    return await this.requestJson<BrowserRecordingSummary>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/recordings/${encodeURIComponent(recordingId)}`,
      undefined,
      {},
      options,
    );
  }

  /** Stops a recording and saves it as an MP4 plus an action log in the
   * browser's source session workspace; the MP4 is also a retained artifact.
   * While the recording is still moving off a slow browser host, or its
   * video is being made, the request is repeated with the same operationId
   * until the save completes or `options.signal` aborts. */
  async saveBrowserRecording(
    workspaceId: string,
    browserSessionId: string,
    recordingId: string,
    request: BrowserRecordingSaveRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserRecordingSaveResponse> {
    for (;;) {
      const response = await this.requestJson<
        BrowserRecordingSaveResponse | BrowserRecordingSaveProgress
      >(
        "POST",
        `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/recordings/${encodeURIComponent(recordingId)}/save`,
        request,
        {},
        options,
      );
      if (!("state" in response)) return response;
      await abortableReadRetryDelay(response.retryAfterMs, options.signal);
    }
  }

  async createBrowserSession(
    workspaceId: string,
    request: CreateBrowserSessionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionMutationResponse> {
    return await this.requestJson<BrowserSessionMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions`,
      request,
      {},
      options,
    );
  }

  async listBrowserTargets(
    workspaceId: string,
    browserSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserTargetListResponse> {
    return await this.requestJson<BrowserTargetListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets`,
      undefined,
      {},
      options,
    );
  }

  async openBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserOpenTargetRequest = {},
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserObservation> {
    return await this.requestJson<BrowserObservation>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets`,
      request,
      {},
      options,
    );
  }

  /** Opens a tab and returns inventory without collecting page content. */
  async openBrowserTargetWithInventory(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserOpenTargetRequest = {},
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserTargetListResponse> {
    return await this.requestJson<BrowserTargetListResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets/open-with-inventory`,
      request,
      {},
      options,
    );
  }

  async selectBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserObservation> {
    return await this.requestJson<BrowserObservation>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets/${encodeURIComponent(targetId)}/select`,
      {},
      {},
      options,
    );
  }

  async captureBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options: OpenGeniRequestOptions = {},
    captureOptions: BrowserScreenshotOptions = {},
  ): Promise<BrowserFrame> {
    const query = new URLSearchParams();
    if (captureOptions.fullPage !== undefined) {
      if (typeof captureOptions.fullPage !== "boolean") {
        throw new TypeError("browser screenshot fullPage must be a boolean");
      }
      query.set("fullPage", String(captureOptions.fullPage));
    }
    if (captureOptions.format !== undefined) {
      if (captureOptions.format !== "jpeg" && captureOptions.format !== "png") {
        throw new TypeError("browser screenshot format must be jpeg or png");
      }
      query.set("format", captureOptions.format);
    }
    if (captureOptions.quality !== undefined) {
      if (
        !Number.isSafeInteger(captureOptions.quality) ||
        captureOptions.quality < 1 ||
        captureOptions.quality > 100
      ) {
        throw new RangeError("browser screenshot quality must be an integer from 1 to 100");
      }
      query.set("quality", String(captureOptions.quality));
    }
    const suffix = query.size > 0 ? `?${query}` : "";
    const response = await this.requestResponse(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets/${encodeURIComponent(targetId)}/screenshot${suffix}`,
      {},
      options,
    );
    const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    const header = response.headers.get("x-opengeni-browser-frame");
    if (
      (mediaType !== "image/jpeg" && mediaType !== "image/png") ||
      !header ||
      header.length > 64 * 1024
    ) {
      await cancelResponseBody(response, "browser frame metadata is invalid");
      throw invalidApiResponseError("browser frame metadata is invalid");
    }
    let metadata: BrowserFrameMetadata;
    try {
      metadata = parseBrowserFrameMetadata(
        JSON.parse(atob(header.replace(/-/gu, "+").replace(/_/gu, "/"))),
      );
    } catch {
      await cancelResponseBody(response, "browser frame metadata is invalid");
      throw invalidApiResponseError("browser frame metadata is invalid");
    }
    const data = await readBoundedResponseBytes(response, 24 * 1024 * 1024, null);
    if (
      metadata.browserSessionId !== browserSessionId ||
      metadata.targetId !== targetId ||
      metadata.mediaType !== mediaType
    ) {
      throw invalidApiResponseError("browser frame evidence does not match its request");
    }
    const hiddenScrolled =
      response.headers.get("x-opengeni-browser-frame-hidden-scrolled-height") ?? "";
    return {
      ...metadata,
      data,
      ...(response.headers.get("x-opengeni-browser-frame-note") === "inexact-scrollbars"
        ? { inexactScrollbars: true as const }
        : {}),
      ...(/^[1-9][0-9]{0,8}$/.test(hiddenScrolled)
        ? { hiddenScrolledHeight: Number(hiddenScrolled) }
        : {}),
    };
  }

  async closeBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserTargetListResponse> {
    return await this.requestJson<BrowserTargetListResponse>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets/${encodeURIComponent(targetId)}`,
      undefined,
      {},
      options,
    );
  }

  async observeBrowserTarget(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserObservation> {
    return await this.requestJson<BrowserObservation>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets/${encodeURIComponent(targetId)}/observation`,
      undefined,
      {},
      options,
    );
  }

  async getBrowserTargetState(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserTargetState> {
    const state = await this.requestJson<BrowserTargetState>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets/${encodeURIComponent(targetId)}/state`,
      undefined,
      {},
      options,
    );
    if (state.browserSessionId !== browserSessionId || state.targetId !== targetId) {
      throw invalidApiResponseError("browser target state belongs to another binding");
    }
    return state;
  }

  async readBrowserDom(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    request: BrowserDomReadRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserDomReadResponse> {
    const result = await this.requestJson<BrowserDomReadResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets/${encodeURIComponent(targetId)}/dom-read`,
      request,
      {},
      options,
    );
    if (
      result.browserSessionId !== browserSessionId ||
      result.targetId !== targetId ||
      result.kind !== request.kind ||
      result.targetGeneration !== request.expectedTargetGeneration ||
      result.documentGeneration !== request.expectedDocumentGeneration ||
      result.frameId !== request.expectedFrameId
    ) {
      throw invalidApiResponseError("browser DOM read belongs to another binding");
    }
    return result;
  }

  async actInBrowser(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserActionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserActionReceipt> {
    return await this.requestJson<BrowserActionReceipt>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/actions`,
      request,
      {},
      options,
    );
  }

  async getBrowserActionReceipt(
    workspaceId: string,
    browserSessionId: string,
    operationId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserActionReceipt> {
    return await this.requestJson<BrowserActionReceipt>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/operations/${encodeURIComponent(operationId)}`,
      undefined,
      {},
      options,
    );
  }

  async listBrowserDiagnostics(
    workspaceId: string,
    browserSessionId: string,
    targetId: string,
    options: BrowserDiagnosticsOptions = {},
  ): Promise<BrowserDiagnosticBatch> {
    return await this.requestJson<BrowserDiagnosticBatch>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/targets/${encodeURIComponent(targetId)}/diagnostics`,
      undefined,
      {
        ...(options.kinds?.length ? { kinds: options.kinds.join(",") } : {}),
        ...(options.after !== undefined ? { after: String(options.after) } : {}),
        ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
      },
      options.signal ? { signal: options.signal } : {},
    );
  }

  async attachBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionAttachmentRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionAttachment> {
    return await this.requestJson<BrowserSessionAttachment>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/attachments`,
      request,
      {},
      options,
    );
  }

  async heartbeatBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionHeartbeatResponse> {
    return await this.requestJson<BrowserSessionHeartbeatResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/heartbeat`,
      {},
      {},
      options,
    );
  }

  async publishBrowserRevision(
    workspaceId: string,
    browserSessionId: string,
    request: PublishBrowserRevisionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<PublishBrowserRevisionResponse> {
    return await this.requestJson<PublishBrowserRevisionResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/revisions`,
      request,
      {},
      options,
    );
  }

  async suspendBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionLifecycleRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionMutationResponse> {
    return await this.requestJson<BrowserSessionMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/suspend`,
      request,
      {},
      options,
    );
  }

  async resumeBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionLifecycleRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionMutationResponse> {
    return await this.requestJson<BrowserSessionMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/resume`,
      request,
      {},
      options,
    );
  }

  async endBrowserSession(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserSessionLifecycleRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserSessionMutationResponse> {
    return await this.requestJson<BrowserSessionMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/end`,
      request,
      {},
      options,
    );
  }

  /** Inspect an active browser's preserved working copy after its controller
   * lost it, for example when its machine's disk was restored from a copy.
   * Read-only; returns the exact manifest digest an adoption must name. */
  async inspectBrowserSessionWorkingCopy(
    workspaceId: string,
    browserSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserWorkingCopyInspection> {
    return await this.requestJson<BrowserWorkingCopyInspection>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/working-copy/inspection`,
      {},
      {},
      options,
    );
  }

  /** Adopt the exact inspected bytes of a preserved working copy as the
   * browser's state. If the reply is lost, read the recorded outcome of the
   * same operationId instead of sending again. */
  async adoptBrowserSessionWorkingCopy(
    workspaceId: string,
    browserSessionId: string,
    request: BrowserWorkingCopyAdoptionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserWorkingCopyAdoptionResponse> {
    return await this.requestJson<BrowserWorkingCopyAdoptionResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/working-copy/adoptions`,
      request,
      {},
      options,
    );
  }

  async getBrowserSessionWorkingCopyAdoption(
    workspaceId: string,
    browserSessionId: string,
    operationId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserWorkingCopyAdoptionResponse> {
    return await this.requestJson<BrowserWorkingCopyAdoptionResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/working-copy/adoptions/${encodeURIComponent(operationId)}`,
      undefined,
      {},
      options,
    );
  }

  /** Revert an unfinished adoption: the browser's own directory goes back in
   * place and the staged copy is kept, never used. The supported way out of
   * a collision or of an adoption nobody wants finished. Retrying the same
   * revert finishes one that stopped part way. */
  async revertBrowserSessionWorkingCopyAdoption(
    workspaceId: string,
    browserSessionId: string,
    operationId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserWorkingCopyAdoptionResponse> {
    return await this.requestJson<BrowserWorkingCopyAdoptionResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/working-copy/adoptions/${encodeURIComponent(operationId)}/revert`,
      {},
      {},
      options,
    );
  }
}

/** The capability catalog, connector tool permissions and MCP discovery. @internal */
class CapabilitiesApi extends BrowsersApi {
  async listCapabilities(workspaceId: string): Promise<CapabilityCatalogResponse> {
    return await this.requestJson<CapabilityCatalogResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/capabilities`,
    );
  }

  /** Add a manual capability catalog item (e.g. a remote MCP server). */
  async createCapability(
    workspaceId: string,
    request: CreateCapabilityCatalogItemRequest,
  ): Promise<CapabilityCatalogItem> {
    return await this.requestJson<CapabilityCatalogItem>(
      "POST",
      `/v1/workspaces/${workspaceId}/capabilities`,
      request,
    );
  }

  getConnectorToolPermissions(
    workspaceId: string,
    capabilityId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ConnectorToolPermissionsResponse>;
  getConnectorToolPermissions(
    workspaceId: string,
    capabilityId: string,
    options?: {
      signal?: AbortSignal;
      connectionId?: string;
      instanceKey?: string;
    },
  ): Promise<ConnectorToolPermissionsResponse>;
  async getConnectorToolPermissions(
    workspaceId: string,
    capabilityId: string,
    options: {
      signal?: AbortSignal;
      connectionId?: string;
      instanceKey?: string;
    } = {},
  ): Promise<ConnectorToolPermissionsResponse> {
    const query = new URLSearchParams();
    if (options.connectionId) query.set("connectionId", options.connectionId);
    if (options.instanceKey) query.set("instanceKey", options.instanceKey);
    return await this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/capabilities/${encodeURIComponent(capabilityId)}/tool-permissions${query.size ? `?${query}` : ""}`,
      undefined,
      {},
      options,
    );
  }

  async updateConnectorToolPermissions(
    workspaceId: string,
    capabilityId: string,
    request: UpdateConnectorToolPermissionsRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ saved: boolean }> {
    return await this.requestJson(
      "PATCH",
      `/v1/workspaces/${workspaceId}/capabilities/${encodeURIComponent(capabilityId)}/tool-permissions`,
      request,
      {},
      options,
    );
  }

  /**
   * Read the workspace's saved Allow/Ask/Block rules for a session MCP server
   * this host attaches (same `id` and exact `url` as in `mcpServers`).
   */
  async getSessionMcpToolPermissions(
    workspaceId: string,
    server: { serverId: string; url: string },
    options: { signal?: AbortSignal } = {},
  ): Promise<SessionMcpToolPermissionsResponse> {
    const query = new URLSearchParams({
      serverId: server.serverId,
      url: server.url,
    });
    return await this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/session-mcp-tool-permissions?${query}`,
      undefined,
      {},
      options,
    );
  }

  /**
   * Set or reset Allow/Ask/Block for a session MCP server's default or named
   * tools. Requires `capabilities:manage`; agents and service principals are
   * refused. Rules apply from each session's next attempt.
   */
  async updateSessionMcpToolPermissions(
    workspaceId: string,
    request: UpdateSessionMcpToolPermissionsRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ saved: boolean }> {
    return await this.requestJson(
      "PATCH",
      `/v1/workspaces/${workspaceId}/session-mcp-tool-permissions`,
      request,
      {},
      options,
    );
  }

  async enableCapability(
    workspaceId: string,
    capabilityId: string,
    request: EnableCapabilityRequest = {},
  ): Promise<CapabilityInstallation> {
    return await this.requestJson<CapabilityInstallation>(
      "POST",
      `/v1/workspaces/${workspaceId}/capabilities/${encodeURIComponent(capabilityId)}/enable`,
      request,
    );
  }

  async disableCapability(
    workspaceId: string,
    capabilityId: string,
  ): Promise<CapabilityInstallation> {
    return await this.requestJson<CapabilityInstallation>(
      "POST",
      `/v1/workspaces/${workspaceId}/capabilities/${encodeURIComponent(capabilityId)}/disable`,
    );
  }

  /**
   * Remove a custom MCP server added in this workspace, so it is no longer
   * on; anyone who may turn integrations on can add it again. Integration
   * admins remove any; a member only one they turned on, while it is on
   * (otherwise 403 `capabilities:manage`). See `canRemove` on catalog items.
   */
  async removeCapabilityInstallation(
    workspaceId: string,
    capabilityId: string,
  ): Promise<RemoveCapabilityInstallationResponse> {
    return await this.requestJson<RemoveCapabilityInstallationResponse>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/capabilities/${encodeURIComponent(capabilityId)}/installation`,
    );
  }

  /**
   * Delete a custom MCP server added in this workspace: its catalog entry and,
   * if it was set up here, its installation. This removes a server that never
   * connected, which `removeCapabilityInstallation` cannot. Connected accounts
   * are kept. Integration admins only (otherwise 403 `capabilities:manage`);
   * `canRemove` on a catalog item that is not on says whether the viewer may.
   */
  async deleteCustomMcpServer(workspaceId: string, capabilityId: string): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/workspaces/${workspaceId}/capabilities/${encodeURIComponent(capabilityId)}`,
    );
  }

  /** Search the official MCP registry for installable capabilities. */
  async discoverMcpCapabilities(
    workspaceId: string,
    options: { query?: string; limit?: number } = {},
  ): Promise<DiscoverMcpCapabilitiesResponse> {
    return await this.requestJson<DiscoverMcpCapabilitiesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/capabilities/discovery/mcp-registry`,
      undefined,
      {
        ...(options.query !== undefined ? { query: options.query } : {}),
        ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
      },
    );
  }

  async discoverPlugins(
    workspaceId: string,
    options: {
      id?: string;
      query?: string;
      provider?: string;
      offset?: number;
    } = {},
  ): Promise<import("@opengeni/contracts").PluginDiscoveryPage> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/capabilities/discovery/plugins`,
      undefined,
      {
        ...(options.id ? { id: options.id } : {}),

        ...(options.query ? { query: options.query } : {}),
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.offset !== undefined ? { offset: String(options.offset) } : {}),
      },
    );
  }

  async inspectMcpAuthentication(
    workspaceId: string,
    url: string,
  ): Promise<{
    kind: "oauth2" | "none" | "unknown";
    message?: string;
  }> {
    return await this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/capabilities/discovery/mcp-auth`,
      { url },
    );
  }

  /** Public, immutably-cached URL for a catalog item's logo, or null when the item has none. */
  catalogAssetUrl(logoAssetPath: string | null): string | null {
    return logoAssetPath ? `${this.baseUrl}/v1/${logoAssetPath}` : null;
  }

  /** Read a passive catalog mark through this client's authenticated transport.
   * Useful when an embedding backend protects even public upstream assets. */
  async downloadCatalogAsset(
    logoAssetPath: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<Blob> {
    if (
      !/^catalog-assets\/[a-zA-Z0-9_./-]+$/.test(logoAssetPath) ||
      logoAssetPath.split("/").some((part) => !part || part === "." || part === "..")
    )
      throw new TypeError("A catalog asset path is required");
    const response = await this.requestResponse("GET", `/v1/${logoAssetPath}`, {}, options);
    const type = response.headers.get("content-type")?.split(";")[0] ?? "";
    if (!type.startsWith("image/")) {
      await response.body?.cancel();
      throw new Error("The catalog asset is not an image");
    }
    const bytes = await readBoundedResponseBytes(response, 2_000_000, null);
    return new Blob([Uint8Array.from(bytes)], { type });
  }
}

/** Channels that organize a workspace's root sessions. @internal */
class ChannelsApi extends CapabilitiesApi {
  // Workspace-shared rail organization for root sessions. sessions:read gates
  // list; sessions:create gates create / update / delete; sessions:control
  // gates re-filing a session.

  async listChannels(workspaceId: string): Promise<Channel[]> {
    return await this.requestJson<Channel[]>("GET", `/v1/workspaces/${workspaceId}/channels`);
  }

  async createChannel(workspaceId: string, request: CreateChannelRequest): Promise<Channel> {
    return await this.requestJson<Channel>(
      "POST",
      `/v1/workspaces/${workspaceId}/channels`,
      request,
    );
  }

  async updateChannel(
    workspaceId: string,
    channelId: string,
    request: UpdateChannelRequest,
  ): Promise<Channel> {
    return await this.requestJson<Channel>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/channels/${channelId}`,
      request,
    );
  }

  async reorderChannels(workspaceId: string, request: ReorderChannelsRequest): Promise<Channel[]> {
    return await this.requestJson<Channel[]>(
      "PUT",
      `/v1/workspaces/${workspaceId}/channels/order`,
      request,
    );
  }

  async deleteChannel(workspaceId: string, channelId: string): Promise<void> {
    await this.requestJson<unknown>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/channels/${channelId}`,
    );
  }

  /** Re-file a session into a channel (null = back to the unfiled inbox). */
  async updateSessionChannel(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionChannelRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/channel`,
      request,
    );
  }
}

/** The company profile, its revisions and the agent policy for it. @internal */
class CompanyProfileApi extends ChannelsApi {
  /**
   * Read the current organization profile plus immutable revision and activation history.
   *
   * @deprecated The organization profile is retired and no longer reaches agents. Use workspace instructions (`listWorkspaceInstructionPolicies`) instead.
   */
  async listCompanyProfile(
    workspaceId: string,
    options: CompanyProfileListOptions = {},
  ): Promise<CompanyProfileListResponse> {
    const params = new URLSearchParams();
    if (options.afterRevision !== undefined)
      params.set("afterRevision", String(options.afterRevision));
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    const query = params.toString();
    return await this.requestJson<CompanyProfileListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/company-profile${query ? `?${query}` : ""}`,
    );
  }

  /** @deprecated The organization profile is retired and no longer reaches agents. Use workspace instructions (`listWorkspaceInstructionPolicies`) instead. */
  async getCompanyProfileRevision(
    workspaceId: string,
    revisionId: string,
  ): Promise<CompanyProfileRevision> {
    return await this.requestJson<CompanyProfileRevision>(
      "GET",
      `/v1/workspaces/${workspaceId}/company-profile/revisions/${encodeURIComponent(revisionId)}`,
    );
  }

  /** @deprecated The organization profile is retired and no longer reaches agents. Use workspace instructions (`listWorkspaceInstructionPolicies`) instead. */
  async getCompanyProfileAgentPolicy(workspaceId: string): Promise<CompanyProfileAgentPolicy> {
    return await this.requestJson<CompanyProfileAgentPolicy>(
      "GET",
      `/v1/workspaces/${workspaceId}/company-profile/agent-policy`,
    );
  }

  /** @deprecated The organization profile is retired and no longer reaches agents. Use workspace instructions (`listWorkspaceInstructionPolicies`) instead. */
  async updateCompanyProfileAgentPolicy(
    workspaceId: string,
    request: UpdateCompanyProfileAgentPolicyRequest,
  ): Promise<CompanyProfileAgentPolicy> {
    return await this.requestJson<CompanyProfileAgentPolicy>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/company-profile/agent-policy`,
      request,
    );
  }

  /** @deprecated The organization profile is retired and no longer reaches agents. Use workspace instructions (`listWorkspaceInstructionPolicies`) instead. */
  async updateCompanyProfile(
    workspaceId: string,
    request: UpdateCompanyProfileRequest,
  ): Promise<CompanyProfileMutationResponse> {
    return await this.requestJson<CompanyProfileMutationResponse>(
      "PUT",
      `/v1/workspaces/${workspaceId}/company-profile`,
      request,
    );
  }

  /** @deprecated The organization profile is retired and no longer reaches agents. Use workspace instructions (`listWorkspaceInstructionPolicies`) instead. */
  async diffCompanyProfileRevisions(
    workspaceId: string,
    request: CompanyProfileDiffRequest,
  ): Promise<CompanyProfileDiffResponse> {
    const params = new URLSearchParams(request);
    return await this.requestJson<CompanyProfileDiffResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/company-profile/diff?${params}`,
    );
  }

  /** @deprecated The organization profile is retired and no longer reaches agents. Use workspace instructions (`listWorkspaceInstructionPolicies`) instead. */
  async activateCompanyProfileRevision(
    workspaceId: string,
    revisionId: string,
    request: ActivateCompanyProfileRevisionRequest,
  ): Promise<CompanyProfileMutationResponse> {
    return await this.requestJson<CompanyProfileMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/company-profile/revisions/${encodeURIComponent(revisionId)}/activate`,
      request,
    );
  }

  /** @deprecated The organization profile is retired and no longer reaches agents. Use workspace instructions (`listWorkspaceInstructionPolicies`) instead. */
  async rollbackCompanyProfile(
    workspaceId: string,
    request: RollbackCompanyProfileRequest,
  ): Promise<CompanyProfileMutationResponse> {
    return await this.requestJson<CompanyProfileMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/company-profile/rollback`,
      request,
    );
  }
}

/** Computer sessions: targets, observation, actions and the clipboard. @internal */
class ComputersApi extends CompanyProfileApi {
  /** Workspace-wide ComputerSession inventory. Associations express
   * relevance, not access; peer sessions intentionally remain discoverable. */
  async listComputerSessions(
    workspaceId: string,
    options: OpenGeniRequestOptions | InteractionSessionListOptions = {},
  ): Promise<ComputerSessionListResponse> {
    const { query, request } = interactionSessionListQuery(options);
    return await this.requestJson<ComputerSessionListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/computer-sessions`,
      undefined,
      query,
      request,
    );
  }

  async getComputerSession(
    workspaceId: string,
    computerSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerSession> {
    return await this.requestJson<ComputerSession>(
      "GET",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}`,
      undefined,
      {},
      options,
    );
  }

  async readComputerClipboard(
    workspaceId: string,
    computerSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerClipboard> {
    return await this.requestJson<ComputerClipboard>(
      "GET",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/clipboard`,
      undefined,
      {},
      options,
    );
  }

  async getComputerInputPosture(
    workspaceId: string,
    computerSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerSessionInputPosture> {
    return await this.requestJson<ComputerSessionInputPosture>(
      "GET",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/input-posture`,
      undefined,
      {},
      options,
    );
  }

  async createComputerSession(
    workspaceId: string,
    request: CreateComputerSessionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerSessionMutationResponse> {
    return await this.requestJson<ComputerSessionMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/computer-sessions`,
      request,
      {},
      options,
    );
  }

  async listComputerTargets(
    workspaceId: string,
    computerSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerTargetListResponse> {
    return await this.requestJson<ComputerTargetListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/targets`,
      undefined,
      {},
      options,
    );
  }

  async observeComputerTarget(
    workspaceId: string,
    computerSessionId: string,
    targetId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerObservation> {
    return await this.requestJson<ComputerObservation>(
      "GET",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/targets/${encodeURIComponent(targetId)}/observation`,
      undefined,
      {},
      options,
    );
  }

  async captureComputerTarget(
    workspaceId: string,
    computerSessionId: string,
    targetId: string,
    options: OpenGeniRequestOptions = {},
    captureOptions: ComputerScreenshotOptions = {},
  ): Promise<ComputerFrame> {
    const query = new URLSearchParams();
    if (captureOptions.region !== undefined) {
      const { x, y, width, height } = captureOptions.region;
      if (
        ![x, y, width, height].every((value) => typeof value === "number" && Number.isFinite(value))
      ) {
        throw new TypeError("computer screenshot region must be four finite numbers");
      }
      if (x < 0 || y < 0 || width <= 0 || height <= 0) {
        throw new RangeError(
          "computer screenshot region needs a non-negative x and y and a positive width and height",
        );
      }
      query.set("region", [x, y, width, height].join(","));
      if (captureOptions.regionFrame !== undefined) {
        const frame = captureOptions.regionFrame;
        if (
          ![frame.width, frame.height].every((value) => Number.isSafeInteger(value) && value > 0)
        ) {
          throw new RangeError(
            "computer screenshot regionFrame must be a positive whole width and height",
          );
        }
        query.set("regionFrame", [frame.width, frame.height].join(","));
      }
    }
    const suffix = query.size > 0 ? `?${query}` : "";
    const response = await this.requestResponse(
      "GET",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/targets/${encodeURIComponent(targetId)}/screenshot${suffix}`,
      {},
      options,
    );
    const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (mediaType !== "image/jpeg" && mediaType !== "image/png") {
      await cancelResponseBody(response, "computer frame media type is invalid");
      throw invalidApiResponseError("computer frame media type is invalid");
    }
    const metadataHeader = response.headers.get("x-opengeni-computer-frame");
    if (!metadataHeader || metadataHeader.length > 32 * 1024) {
      await cancelResponseBody(response, "computer frame metadata is invalid");
      throw invalidApiResponseError("computer frame metadata is invalid");
    }
    let metadata: ReturnType<typeof decodeComputerFrameMetadataHeader>;
    try {
      metadata = decodeComputerFrameMetadataHeader(metadataHeader);
    } catch {
      await cancelResponseBody(response, "computer frame metadata is invalid");
      throw invalidApiResponseError("computer frame metadata is invalid");
    }
    const bytes = await readBoundedResponseBytes(response, 256 * 1024, null);
    const mismatchReason = computerFrameEvidenceMismatchReason(metadata, {
      computerSessionId,
      targetId,
      mediaType,
      sha256: await sha256Hex(bytes),
    });
    if (mismatchReason) {
      throw invalidApiResponseError("computer frame evidence does not match its request");
    }
    return { ...metadata, data: bytes };
  }

  async callNativeComputerTool(
    workspaceId: string,
    computerSessionId: string,
    request: ComputerNativeCallRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerNativeReceipt> {
    return await this.requestJson<ComputerNativeReceipt>(
      "POST",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/native-calls`,
      request,
      {},
      options,
    );
  }

  async actInComputer(
    workspaceId: string,
    computerSessionId: string,
    request: ComputerActionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerActionReceipt> {
    return await this.requestJson<ComputerActionReceipt>(
      "POST",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/actions`,
      request,
      {},
      options,
    );
  }

  async getNativeComputerToolReceipt(
    workspaceId: string,
    computerSessionId: string,
    operationId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerNativeReceipt> {
    const receipt = await this.requestJson<ComputerNativeReceipt>(
      "GET",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/operations/${encodeURIComponent(operationId)}`,
      undefined,
      {},
      options,
    );
    // The shared receipt endpoint can return either operation kind. Keep the
    // SDK's native/browser bundle schema-free while refusing the wrong kind.
    if (receipt?.targetId !== null) throw new Error("Expected a native computer receipt");
    return receipt;
  }

  async getComputerActionReceipt(
    workspaceId: string,
    computerSessionId: string,
    operationId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerActionReceipt> {
    const receipt = await this.requestJson<ComputerActionReceipt>(
      "GET",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/operations/${encodeURIComponent(operationId)}`,
      undefined,
      {},
      options,
    );
    if (typeof receipt?.targetId !== "string")
      throw new Error("Expected a computer action receipt");
    return receipt;
  }

  async attachComputerSession(
    workspaceId: string,
    computerSessionId: string,
    request: ComputerSessionAttachmentRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerSessionAttachment> {
    const attachment = await this.requestJson<ComputerSessionAttachment>(
      "POST",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/attachments`,
      request,
      {},
      options,
    );
    if (attachment.stream.kind === "direct_rfb") {
      return {
        ...attachment,
        stream: {
          ...attachment.stream,
          inputAllowed: attachment.stream.inputAllowed === true,
        },
      };
    }
    return attachment;
  }

  async heartbeatComputerSession(
    workspaceId: string,
    computerSessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerSessionHeartbeatResponse> {
    return await this.requestJson<ComputerSessionHeartbeatResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/heartbeat`,
      {},
      {},
      options,
    );
  }

  async endComputerSession(
    workspaceId: string,
    computerSessionId: string,
    request: ComputerSessionLifecycleRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComputerSessionMutationResponse> {
    return await this.requestJson<ComputerSessionMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/computer-sessions/${encodeURIComponent(computerSessionId)}/end`,
      request,
      {},
      options,
    );
  }
}

/** Connections to outside services: OAuth, credentials, vaults and personal GitHub. @internal */
class ConnectionsApi extends ComputersApi {
  /** The workspace's HTTP credential provider, or null when none is configured. */
  async getWorkspaceCredentialProvider(
    workspaceId: string,
  ): Promise<GetWorkspaceCredentialProviderResponse> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/credential-provider`);
  }

  /**
   * Create or update the workspace credential provider. The signing secret is
   * returned only when the provider is first created; store it then.
   */
  async putWorkspaceCredentialProvider(
    workspaceId: string,
    request: PutWorkspaceCredentialProviderRequest,
  ): Promise<PutWorkspaceCredentialProviderResponse> {
    return this.requestJson("PUT", `/v1/workspaces/${workspaceId}/credential-provider`, request);
  }

  async deleteWorkspaceCredentialProvider(workspaceId: string): Promise<void> {
    await this.requestVoid("DELETE", `/v1/workspaces/${workspaceId}/credential-provider`);
  }

  /** Uses this client's fixed actor and standard contract/error/abort handling.
   * Disconnect revokes Opengeni connection access, not upstream provider consent. */

  connectTransport(): import("@opengeni/connect").ConnectTransport {
    const root = (workspaceId: string) =>
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/connect`;
    return {
      catalog: (workspaceId, options) =>
        this.requestJson("GET", `${root(workspaceId)}/catalog`, undefined, undefined, options),
      accounts: (workspaceId, options) =>
        this.requestJson("GET", `${root(workspaceId)}/accounts`, undefined, undefined, options),
      pending: (workspaceId, options) =>
        this.requestJson("GET", `${root(workspaceId)}/attempts`, undefined, undefined, options),
      finishUnfinished: (workspaceId, options) =>
        this.requestJson(
          "POST",
          `${root(workspaceId)}/attempts/finish`,
          undefined,
          undefined,
          options,
        ),
      begin: (workspaceId, input, options) =>
        this.requestJson("POST", `${root(workspaceId)}/attempts`, input, undefined, options),
      get: (workspaceId, id, options) =>
        this.requestJson(
          "GET",
          `${root(workspaceId)}/attempts/${encodeURIComponent(id)}`,
          undefined,
          undefined,
          options,
        ),
      advance: (workspaceId, id, input, options) =>
        this.requestJson(
          "POST",
          `${root(workspaceId)}/attempts/${encodeURIComponent(id)}/advance`,
          input,
          undefined,
          options,
        ),
      cancel: (workspaceId, id, input, options) =>
        this.requestJson(
          "POST",
          `${root(workspaceId)}/attempts/${encodeURIComponent(id)}/cancel`,
          input,
          undefined,
          options,
        ),
      disconnect: async (workspaceId, id, options) => {
        if (id.startsWith("social:")) {
          const connectionId = id.slice("social:".length);
          if (!/^[0-9a-f-]{36}$/i.test(connectionId)) throw new Error("Invalid social account ID");
          await this.disconnectSocialConnection(workspaceId, connectionId);
          return;
        }
        if (id.startsWith("github-installation:")) {
          const installationId = id.slice("github-installation:".length);
          if (
            !/^[1-9][0-9]*$/.test(installationId) ||
            !Number.isSafeInteger(Number(installationId))
          )
            throw new Error("Invalid GitHub installation ID");
          await this.requestJson(
            "DELETE",
            `/v1/workspaces/${encodeURIComponent(workspaceId)}/github/installations/${installationId}`,
            undefined,
            undefined,
            options,
          );
          return;
        }
        const expectedVersion = options?.expectedVersion;
        if (
          expectedVersion !== undefined &&
          (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
        ) {
          throw new Error("invalid expected connection version");
        }
        const query = expectedVersion === undefined ? "" : `?expectedVersion=${expectedVersion}`;
        await this.requestJson(
          "DELETE",
          `/v1/workspaces/${encodeURIComponent(workspaceId)}/connections/${encodeURIComponent(id)}${query}`,
          undefined,
          undefined,
          options,
        );
      },
    };
  }

  /** @deprecated Integration Knowledge sync was removed; the server answers 410. This method goes in the next SDK major. */
  async browseAtlassianSources(
    workspaceId: string,
    connectionId: string,
  ): Promise<import("@opengeni/contracts/atlassian").AtlassianBrowseResponse> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/connections/atlassian/${connectionId}/browse`,
    );
  }

  /** @deprecated Integration Knowledge sync was removed; the server answers 410. This method goes in the next SDK major. */
  async saveAtlassianSources(
    workspaceId: string,
    connectionId: string,
    request: import("@opengeni/contracts/atlassian").SaveAtlassianSourcesRequest,
  ): Promise<import("./types").ConnectionResponse> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/connections/atlassian/${connectionId}/source`,
      request,
    );
  }

  /** @deprecated Integration Knowledge sync was removed; the server answers 410. This method goes in the next SDK major. */
  async setAtlassianLifecycle(
    workspaceId: string,
    connectionId: string,
    request: import("@opengeni/contracts/atlassian").AtlassianLifecycleActionRequest,
  ): Promise<import("./types").ConnectionResponse> {
    return this.requestJson(
      "PATCH",
      `/v1/workspaces/${workspaceId}/connections/atlassian/${connectionId}/lifecycle`,
      request,
    );
  }

  /** Begin durable setup. Completion requirements are provider-specific. */
  beginConnect(
    workspaceId: string,
    request: {
      providerId: string;
      ownership: "personal" | "workspace";
      returnUrl: string;
      idempotencyKey: string;
      reconnectAccountId?: string;
      /** Additional provider access to ask for; only with `reconnectAccountId`. */
      requestedScopes?: string[];
      installationTarget?: import("@opengeni/contracts/connect").ConnectInstallationTarget;
    },
  ): Promise<import("@opengeni/contracts/connect").ConnectAttempt>;
  beginConnect(
    workspaceId: string,
    request: import("@opengeni/contracts/connect").BeginConnectRequest,
  ): Promise<import("@opengeni/contracts/connect").ConnectAttempt>;
  async beginConnect(
    workspaceId: string,
    request: {
      providerId: string;
      ownership: "personal" | "workspace";
      returnUrl: string;
      idempotencyKey: string;
      reconnectAccountId?: string;
      requestedScopes?: string[];
      installationTarget?: import("@opengeni/contracts/connect").ConnectInstallationTarget;
      mcpSetup?: import("@opengeni/contracts/connect").PreparedMcpSetup;
    },
  ): Promise<import("@opengeni/contracts/connect").ConnectAttempt> {
    return this.requestJson("POST", `/v1/workspaces/${workspaceId}/connect/attempts`, request);
  }

  // Metadata reads never carry values; `revealField` is the one audited
  // plaintext route. `{{secret:…}}` references resolve at execution time.

  /** Vault, item, field-history, session-policy and 1Password routes for one workspace. */
  vaults(workspaceId: string): VaultsApi {
    return vaultsApi(this, workspaceId);
  }

  /** This authenticated user's accounts across the organization, plus current-workspace shared accounts.
   * Inactive accounts are opt-in for settings display; execution pickers keep the active default. */
  async listOwnConnectionAccounts(
    workspaceId: string,
    options: { includeInactive?: boolean } = {},
  ): Promise<ConnectionMetadata[]> {
    const response = await this.requestJson<ListConnectionsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/connections/accounts`,
      undefined,
      options.includeInactive === true ? { includeInactive: "true" } : {},
    );
    return response.connections;
  }

  async listConnections(workspaceId: string): Promise<ConnectionMetadata[]> {
    const response = await this.requestJson<ListConnectionsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/connections`,
    );
    return response.connections;
  }

  /** Secret-free status for the caller's exact personal GitHub connection. */
  async personalGitHubStatus(workspaceId: string): Promise<PersonalGitHubConnectionStatusResponse> {
    return await this.requestJson<PersonalGitHubConnectionStatusResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/connections/github`,
    );
  }

  /** Start the dedicated personal GitHub authorization-code + PKCE flow. */
  async startPersonalGitHubOAuth(
    workspaceId: string,
    request: Omit<PersonalGitHubOAuthStartRequest, "connectionId"> = {},
  ): Promise<PersonalGitHubOAuthStartResponse> {
    return await this.requestJson<PersonalGitHubOAuthStartResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/connections/github/oauth/start`,
      request,
    );
  }

  /** Re-authorize one exact personal GitHub Connection generation in place. */
  async reconnectPersonalGitHub(
    workspaceId: string,
    connectionId: string,
    request: Omit<PersonalGitHubOAuthStartRequest, "connectionId"> = {},
  ): Promise<PersonalGitHubOAuthStartResponse> {
    return await this.requestJson<PersonalGitHubOAuthStartResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}/github/reconnect`,
      request,
    );
  }

  /** Revoke one exact generation through an idempotent owner-only disconnect. */
  async disconnectPersonalGitHub(
    workspaceId: string,
    connectionId: string,
    request: PersonalGitHubDisconnectRequest,
  ): Promise<ConnectionMetadata> {
    const response = await this.requestJson<ConnectionResponse>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}`,
      request,
    );
    return response.connection;
  }

  /** Browse one bounded page of repositories visible to one exact owner connection. */
  async listPersonalGitHubRepositories(
    workspaceId: string,
    connectionId: string,
    options: ListPersonalGitHubRepositoriesOptions = {},
  ): Promise<ListPersonalGitHubRepositoriesResponse> {
    return await this.requestJson<ListPersonalGitHubRepositoriesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}/github/repositories`,
      undefined,
      {
        ...(options.cursor !== undefined ? { cursor: String(options.cursor) } : {}),
        ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
        ...(options.query ? { query: options.query } : {}),
      },
    );
  }

  /** Atomically replace the exact owner connection's selected repository set. */
  async replacePersonalGitHubRepositorySelections(
    workspaceId: string,
    connectionId: string,
    request: ReplacePersonalGitHubRepositorySelectionsRequest,
  ): Promise<PersonalGitHubRepositorySelectionState> {
    return await this.requestJson<PersonalGitHubRepositorySelectionState>(
      "PUT",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}/github/repositories`,
      request,
    );
  }

  /** Revalidate every selected repository without accepting provider URLs from the caller. */
  async verifyPersonalGitHubRepositorySelections(
    workspaceId: string,
    connectionId: string,
    request: VerifyPersonalGitHubRepositorySelectionsRequest,
  ): Promise<PersonalGitHubRepositorySelectionState> {
    return await this.requestJson<PersonalGitHubRepositorySelectionState>(
      "POST",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}/github/repositories/verify`,
      request,
    );
  }

  async createConnection(
    workspaceId: string,
    request: CreateConnectionRequest,
  ): Promise<ConnectionMetadata> {
    const response = await this.requestJson<ConnectionResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/connections`,
      request,
    );
    return response.connection;
  }

  /**
   * Verify a pasted Fiken personal API token and store it as the
   * workspace-shared Fiken connection (or rewrite an existing one in place).
   */
  async installFikenConnection(
    workspaceId: string,
    request: FikenInstallRequest,
  ): Promise<ConnectionMetadata> {
    const response = await this.requestJson<ConnectionResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/connections/fiken/install`,
      request,
    );
    return response.connection;
  }

  /** Start the Fiken OAuth flow for the workspace-shared Fiken connection. */
  async startFikenOAuth(
    workspaceId: string,
    request: FikenOAuthStartRequest = {},
  ): Promise<FikenOAuthStartResponse> {
    return await this.requestJson<FikenOAuthStartResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/connections/fiken/oauth/start`,
      request,
    );
  }

  async updateConnection(
    workspaceId: string,
    connectionId: string,
    request: UpdateConnectionRequest,
  ): Promise<ConnectionMetadata> {
    const response = await this.requestJson<ConnectionResponse>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}`,
      request,
    );
    return response.connection;
  }

  async deleteConnection(workspaceId: string, connectionId: string): Promise<ConnectionMetadata> {
    const response = await this.requestJson<ConnectionResponse>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}`,
    );
    return response.connection;
  }

  /**
   * @deprecated The native Google Drive source connection was removed with
   * Integration Knowledge sync. Use `deleteConnection`; this method goes in
   * the next SDK major.
   */
  async disconnectGoogleDriveConnection(
    workspaceId: string,
    connectionId: string,
    request: GoogleDriveDisconnectRequest,
  ): Promise<ConnectionMetadata> {
    const response = await this.requestJson<ConnectionResponse>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}`,
      request,
    );
    return response.connection;
  }

  /** @deprecated Integration Knowledge sync was removed; the server answers 410. This method goes in the next SDK major. */
  async transitionGoogleDriveLifecycle(
    workspaceId: string,
    connectionId: string,
    request: GoogleDriveLifecycleActionRequest,
  ): Promise<ConnectionMetadata> {
    const response = await this.requestJson<ConnectionResponse>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/connections/google-drive/${connectionId}/lifecycle`,
      request,
    );
    return response.connection;
  }

  /** Start an OAuth connection flow; redirect the user to the returned `authorizationUrl`. */
  async startConnectionOAuth(
    workspaceId: string,
    request: OAuthStartRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<OAuthStartResponse> {
    return await this.requestJson<OAuthStartResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/connections/oauth/start`,
      request,
      {},
      options,
    );
  }

  /**
   * Start a first-party social OAuth flow (X / Reddit); redirect the user to
   * the returned `authorizationUrl`. The completed connection lands in
   * `listSocialConnections`.
   */
  async startSocialOAuth(
    workspaceId: string,
    request: SocialOAuthStartRequest,
  ): Promise<OAuthStartResponse> {
    return await this.requestJson<OAuthStartResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/social/oauth/start`,
      request,
    );
  }

  /** Connected social accounts (X / Reddit / pushed custom providers). */
  async listSocialConnections(workspaceId: string): Promise<SocialConnection[]> {
    return await this.requestJson<SocialConnection[]>(
      "GET",
      `/v1/workspaces/${workspaceId}/social/connections`,
    );
  }

  /** Drop the stored social OAuth credential and disable the connection. */
  async disconnectSocialConnection(
    workspaceId: string,
    connectionId: string,
  ): Promise<SocialConnection> {
    return await this.requestJson<SocialConnection>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/social/connections/${connectionId}`,
    );
  }
}

/** The organization console, and sessions across an organization. @internal */
class ConsoleApi extends ConnectionsApi {
  /**
   * One page of sessions across every shared workspace of the organization the
   * caller may read within its live workspace scope (an organization API key, or
   * the organization's owner or an admin). Each row carries its `workspaceId`; read events,
   * history, and files through the ordinary workspace methods. Personal
   * workspaces are never included and private sessions stay invisible.
   */
  async listOrganizationSessions(
    organizationId: string,
    options: ListOrganizationSessionsOptions = {},
  ): Promise<OrganizationSessionListResponse> {
    return await this.requestJson<OrganizationSessionListResponse>(
      "GET",
      `/v1/organizations/${organizationId}/sessions`,
      undefined,
      {
        ...(options.limit === undefined ? {} : { limit: String(options.limit) }),
        ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
        ...(options.scopeSubjectId ? { scopeSubjectId: options.scopeSubjectId } : {}),
        ...(options.status === undefined ? {} : { status: options.status }),
      },
      { signal: options.signal },
    );
  }

  /**
   * Every session `listOrganizationSessions` would return, following
   * `nextCursor` page by page until the organization is exhausted. A page may
   * be shorter than `limit` while more pages remain, so callers must not treat
   * a short page as the end.
   */
  async *iterateOrganizationSessions(
    organizationId: string,
    options: Omit<ListOrganizationSessionsOptions, "cursor"> = {},
  ): AsyncGenerator<Session, void, undefined> {
    let cursor: string | undefined;
    do {
      const page: OrganizationSessionListResponse = await this.listOrganizationSessions(
        organizationId,
        {
          ...options,
          ...(cursor === undefined ? {} : { cursor }),
        },
      );
      for (const session of page.sessions) {
        yield session;
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
  }

  /** Console Overview: organization spend, managed and team workspaces, sessions and end users. */
  async getConsoleSummary(
    organizationId: string,
    options: { range?: ConsoleRange; signal?: AbortSignal } = {},
  ): Promise<ConsoleSummary> {
    return await this.requestJson<ConsoleSummary>(
      "GET",
      `/v1/organizations/${organizationId}/console/summary`,
      undefined,
      options.range ? { range: options.range } : {},
      { signal: options.signal },
    );
  }

  /** Every shared workspace of the organization, managed by the product or the team's own. */
  async listConsoleWorkspaces(
    organizationId: string,
    options: {
      range?: ConsoleRange;
      kind?: "all" | ConsoleWorkspaceKind;
      signal?: AbortSignal;
    } = {},
  ): Promise<ConsoleWorkspaceListResponse> {
    return await this.requestJson<ConsoleWorkspaceListResponse>(
      "GET",
      `/v1/organizations/${organizationId}/console/workspaces`,
      undefined,
      {
        ...(options.range ? { range: options.range } : {}),
        ...(options.kind ? { kind: options.kind } : {}),
      },
      { signal: options.signal },
    );
  }

  /** Mark a workspace as managed by the product, or as the team's own. Audited. */
  async updateConsoleWorkspace(
    organizationId: string,
    workspaceId: string,
    request: UpdateConsoleWorkspaceRequest,
  ): Promise<{ workspaceId: string; kind: ConsoleWorkspaceKind }> {
    return await this.requestJson(
      "PUT",
      `/v1/organizations/${organizationId}/console/workspaces/${workspaceId}`,
      request,
    );
  }

  /**
   * Reviewable sessions across the organization's managed workspaces, newest
   * first: shared sessions and those private to the product's end users.
   * Opengeni accounts' private chats are never listed.
   */
  async listConsoleSessions(
    organizationId: string,
    options: {
      limit?: number;
      cursor?: string;
      workspaceId?: string;
      q?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<ConsoleSessionListResponse> {
    return await this.requestJson<ConsoleSessionListResponse>(
      "GET",
      `/v1/organizations/${organizationId}/console/sessions`,
      undefined,
      {
        ...(options.limit === undefined ? {} : { limit: String(options.limit) }),
        ...(options.cursor ? { cursor: options.cursor } : {}),
        ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
        ...(options.q ? { q: options.q } : {}),
      },
      { signal: options.signal },
    );
  }

  /** One reviewable session with cost, tokens and ratings. Each open is written to the audit log. */
  async getConsoleSession(
    organizationId: string,
    workspaceId: string,
    sessionId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ConsoleSessionDetail> {
    return await this.requestJson<ConsoleSessionDetail>(
      "GET",
      `/v1/organizations/${organizationId}/console/workspaces/${workspaceId}/sessions/${sessionId}`,
      undefined,
      {},
      { signal: options.signal },
    );
  }

  /** The transcript of a reviewable session, oldest first (full review level only). */
  async listConsoleSessionEvents(
    organizationId: string,
    workspaceId: string,
    sessionId: string,
    options: { after?: number; limit?: number; signal?: AbortSignal } = {},
  ): Promise<{ events: SessionEvent[]; hasMore: boolean; nextAfter: number | null }> {
    return await this.requestJson(
      "GET",
      `/v1/organizations/${organizationId}/console/workspaces/${workspaceId}/sessions/${sessionId}/events`,
      undefined,
      {
        ...(options.after === undefined ? {} : { after: String(options.after) }),
        ...(options.limit === undefined ? {} : { limit: String(options.limit) }),
      },
      { signal: options.signal },
    );
  }

  async getConsoleSettings(
    organizationId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<ConsoleSettings> {
    return await this.requestJson<ConsoleSettings>(
      "GET",
      `/v1/organizations/${organizationId}/console/settings`,
      undefined,
      {},
      { signal: options.signal },
    );
  }

  /** Set what owners and admins may see of end-user sessions: full, metadata or off. Audited. */
  async updateConsoleSettings(
    organizationId: string,
    request: UpdateConsoleSettingsRequest,
  ): Promise<ConsoleSettings> {
    return await this.requestJson<ConsoleSettings>(
      "PUT",
      `/v1/organizations/${organizationId}/console/settings`,
      request,
    );
  }

  /** Console audit log, newest first: transcript opens and setting changes. */
  async listConsoleAuditLog(
    organizationId: string,
    options: { limit?: number; cursor?: string; sessionId?: string; signal?: AbortSignal } = {},
  ): Promise<ConsoleAuditEventListResponse> {
    return await this.requestJson<ConsoleAuditEventListResponse>(
      "GET",
      `/v1/organizations/${organizationId}/console/audit-log`,
      undefined,
      {
        ...(options.limit === undefined ? {} : { limit: String(options.limit) }),
        ...(options.cursor ? { cursor: options.cursor } : {}),
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      },
      { signal: options.signal },
    );
  }

  /** Who created each organization key and the spend in the workspaces it created. */
  async getConsoleApiKeyUsage(
    organizationId: string,
    options: { range?: ConsoleRange; signal?: AbortSignal } = {},
  ): Promise<ConsoleApiKeyUsageResponse> {
    return await this.requestJson<ConsoleApiKeyUsageResponse>(
      "GET",
      `/v1/organizations/${organizationId}/console/api-keys`,
      undefined,
      options.range ? { range: options.range } : {},
      { signal: options.signal },
    );
  }
}

/** Event sources, their deliveries and inbound events. @internal */
class EventSourcesApi extends ConsoleApi {
  // A webhook source gets its own URL; its signing secret is returned once, on
  // create and on rotate. Automations name sources in their `events` triggers.

  async listEventSources(workspaceId: string): Promise<EventSource[]> {
    const response = await this.requestJson<{ sources: EventSource[] }>(
      "GET",
      `/v1/workspaces/${workspaceId}/event-sources`,
    );
    return response.sources;
  }

  /**
   * Sources the caller can use without setting them up, listed by key until
   * used: MCP servers they are signed in to that offer events, their Gmail
   * accounts and This workspace. Create one with `createEventSource` and the
   * request `readyEventSourceRequest(key)` gives; adding it again returns the
   * same source. A trigger may also name one by its key.
   */
  async listReadyEventSources(workspaceId: string): Promise<ReadyEventSource[]> {
    const response = await this.requestJson<{ sources: ReadyEventSource[] }>(
      "GET",
      `/v1/workspaces/${workspaceId}/event-sources/ready`,
    );
    return response.sources;
  }

  async createEventSource(
    workspaceId: string,
    request: CreateEventSourceRequest,
  ): Promise<CreateEventSourceResponse> {
    return await this.requestJson<CreateEventSourceResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/event-sources`,
      request,
    );
  }

  async getEventSource(workspaceId: string, sourceId: string): Promise<EventSource> {
    return await this.requestJson<EventSource>(
      "GET",
      `/v1/workspaces/${workspaceId}/event-sources/${sourceId}`,
    );
  }

  async updateEventSource(
    workspaceId: string,
    sourceId: string,
    request: UpdateEventSourceRequest,
  ): Promise<EventSource> {
    return await this.requestJson<EventSource>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/event-sources/${sourceId}`,
      request,
    );
  }

  /** Refused with 409 while an automation still listens to the source. */
  async deleteEventSource(workspaceId: string, sourceId: string): Promise<void> {
    await this.requestJson<unknown>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/event-sources/${sourceId}`,
    );
  }

  /** A new signing secret for a Standard Webhooks source, shown once. */
  async rotateEventSourceSecret(
    workspaceId: string,
    sourceId: string,
  ): Promise<RotateEventSourceSecretResponse> {
    return await this.requestJson<RotateEventSourceSecretResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/event-sources/${sourceId}/rotate-secret`,
    );
  }

  /** Send a test event through the source, as if its app had sent it. */
  async sendTestEvent(
    workspaceId: string,
    sourceId: string,
    request: SendTestEventRequest = {},
  ): Promise<SendTestEventResponse> {
    return await this.requestJson<SendTestEventResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/event-sources/${sourceId}/test`,
      request,
    );
  }

  /** The source's delivery log, newest first. */
  async listEventDeliveries(
    workspaceId: string,
    sourceId: string,
    options: { limit?: number; cursor?: string } = {},
  ): Promise<ListEventDeliveriesResponse> {
    return await this.requestJson<ListEventDeliveriesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/event-sources/${sourceId}/deliveries`,
      undefined,
      eventPageQuery(options),
    );
  }

  /** Process a stored delivery again; its events fire triggers again. */
  async replayEventDelivery(
    workspaceId: string,
    sourceId: string,
    deliveryId: string,
  ): Promise<EventDelivery> {
    const response = await this.requestJson<{ delivery: EventDelivery }>(
      "POST",
      `/v1/workspaces/${workspaceId}/event-sources/${sourceId}/deliveries/${deliveryId}/replay`,
    );
    return response.delivery;
  }

  /** The source's normalized events, newest first. */
  async listInboundEvents(
    workspaceId: string,
    sourceId: string,
    options: { limit?: number; cursor?: string } = {},
  ): Promise<ListInboundEventsResponse> {
    return await this.requestJson<ListInboundEventsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/event-sources/${sourceId}/events`,
      undefined,
      eventPageQuery(options),
    );
  }

  /** Event types a trigger can listen to on this source, known and recently seen. */
  async listEventSourceTypes(
    workspaceId: string,
    sourceId: string,
  ): Promise<EventTypeDescriptor[]> {
    const response = await this.requestJson<{
      eventTypes: EventTypeDescriptor[];
    }>("GET", `/v1/workspaces/${workspaceId}/event-sources/${sourceId}/event-types`);
    return response.eventTypes;
  }
}

/** File upload and download, retained artifacts and their safe delivery. @internal */
class FilesApi extends EventSourcesApi {
  /** Step 1 of the upload flow: returns the pre-signed PUT target. */
  async beginFileUpload(
    workspaceId: string,
    request: CreateFileUploadRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<CreateFileUploadResponse> {
    return await this.requestJson<CreateFileUploadResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/files/uploads`,
      request,
      {},
      options,
    );
  }

  /** Step 3 of the upload flow: server verifies the object and marks it ready. */
  async completeFileUpload(
    workspaceId: string,
    uploadId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<FileAsset> {
    const response = await this.requestJson<CompleteFileUploadResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/files/uploads/${uploadId}/complete`,
      undefined,
      {},
      options,
    );
    return response.file;
  }

  /**
   * The whole upload flow as one call: begin -> PUT the bytes to the signed
   * URL (with its required headers; no API auth is sent to object storage)
   * -> complete. Returns the ready `FileAsset`.
   */
  async uploadFile(workspaceId: string, input: UploadFileInput): Promise<FileAsset> {
    if (
      input.timeoutMs !== undefined &&
      (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0)
    ) {
      throw new Error("File upload timeout must be a positive number");
    }
    assertBrowserFileUploadSecureContext();
    const cancelledError = () => new Error("File upload was cancelled.");
    if (input.signal?.aborted) throw cancelledError();
    const withTimeout = async <T>(
      timeoutMs: number,
      operation: (signal: AbortSignal) => Promise<T>,
    ): Promise<T> => {
      const controller = new AbortController();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let onCancel: (() => void) | undefined;
      const timedOut = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(new Error("File upload timed out. Retry the upload."));
        }, timeoutMs);
        // The caller's signal stops the step in flight the same way.
        onCancel = () => {
          controller.abort();
          reject(cancelledError());
        };
        if (input.signal?.aborted) onCancel();
        else input.signal?.addEventListener("abort", onCancel, { once: true });
      });
      try {
        return await Promise.race([operation(controller.signal), timedOut]);
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
        if (onCancel) input.signal?.removeEventListener("abort", onCancel);
      }
    };
    const payload = fileUploadPayload(input.data);
    const sizeBytes = payload.sizeBytes;
    // Web Crypto hashes only whole buffers, so a very large file is uploaded
    // without a digest (its size is still verified) rather than read into memory.
    const sha256 =
      input.sha256 ??
      (payload.kind === "bytes" && sizeBytes <= FILE_UPLOAD_DIGEST_MAX_BYTES
        ? await sha256ForUpload(payload.body)
        : undefined);
    const upload = await withTimeout(
      30_000,
      async (signal) =>
        await this.beginFileUpload(
          workspaceId,
          {
            filename: input.filename,
            contentType: input.contentType,
            ...(input.scope ? { scope: input.scope } : {}),
            sizeBytes,
            ...(sha256 ? { sha256 } : {}),
            ...(input.appShot ? { appShot: input.appShot } : {}),
            ...(input.pastedText ? { pastedText: input.pastedText } : {}),
            // Bytes the SDK holds can go in parts; a caller's source sends one PUT.
            ...(payload.kind === "bytes" ? { multipart: true } : {}),
          },
          { signal },
        ),
    );
    // Give large valid uploads enough time at a conservative 256 KiB/s while
    // still bounding an object-storage request that never settles.
    const transferTimeoutMs =
      input.timeoutMs ?? Math.max(120_000, Math.ceil(sizeBytes / (256 * 1024)) * 1_000);
    if (payload.kind === "source") {
      const sent = await withTimeout(
        transferTimeoutMs,
        async (signal) =>
          await payload.source.send({
            url: upload.putUrl,
            headers: { ...upload.requiredHeaders },
            sizeBytes,
            signal,
          }),
      );
      if (sent.status < 200 || sent.status > 299) {
        // Object-storage error bodies are not API errors; report the status alone.
        throw new OpenGeniApiError(sent.status, "", { mutation: true });
      }
      return await withTimeout(
        30_000,
        async (signal) => await this.completeFileUpload(workspaceId, upload.uploadId, { signal }),
      );
    }
    if (upload.parts && upload.parts.length > 0) {
      // Parts go a few at a time; a failed part is sent again on its own after
      // a randomized, growing pause. Once a part has failed for good, no
      // further parts start.
      const body = typeof payload.body === "string" ? new Blob([payload.body]) : payload.body;
      const queue = [...upload.parts];
      let failed = false;
      const sendPart = async (part: FileUploadPart) => {
        const partTimeoutMs =
          input.timeoutMs ?? Math.max(120_000, Math.ceil(part.sizeBytes / (256 * 1024)) * 1_000);
        for (let attempt = 1; ; attempt += 1) {
          try {
            const response = await withTimeout(
              partTimeoutMs,
              async (signal) =>
                await this.fetchImpl(part.url, {
                  method: "PUT",
                  credentials: "omit",
                  headers: { ...part.requiredHeaders },
                  body: body.slice(part.offset, part.offset + part.sizeBytes),
                  signal,
                }),
            );
            if (!response.ok) throw await apiErrorFromResponse(response, { method: "PUT" });
            return;
          } catch (error) {
            if (
              failed ||
              input.signal?.aborted ||
              attempt >= FILE_UPLOAD_PART_ATTEMPTS ||
              !retryablePartFailure(error)
            ) {
              failed = true;
              throw error;
            }
            await partRetryPause(attempt, input.signal);
            if (input.signal?.aborted || failed) throw error;
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(FILE_UPLOAD_PARTS_IN_FLIGHT, queue.length) }, async () => {
          for (;;) {
            // Another worker's part may have failed for good while this one sent.
            if (failed) return;
            const part = queue.shift();
            if (!part) return;
            await sendPart(part);
          }
        }),
      );
      return await withTimeout(
        30_000,
        async (signal) => await this.completeFileUpload(workspaceId, upload.uploadId, { signal }),
      );
    }
    const putResponse = await withTimeout(
      transferTimeoutMs,
      async (signal) =>
        await this.fetchImpl(upload.putUrl, {
          method: "PUT",
          // Signed object-storage URLs carry their own short-lived authority.
          // Browser cookies and HTTP auth must never accompany this cross-origin
          // request: credentialed fetches are incompatible with wildcard CORS and
          // can leak ambient credentials to a caller-selected storage endpoint.
          credentials: "omit",
          // The backend's requiredHeaders already carry the canonical lowercase
          // `content-type` for every storage backend (Azure/S3/GCS). Do NOT also set
          // a `Content-Type` key here: WHATWG Headers treats the two casings as the
          // same header and comma-joins their values (e.g. "text/plain, text/plain"),
          // which the object store persists verbatim and COMPLETE then rejects (422),
          // and which breaks S3's presigned-URL signature.
          headers: { ...upload.requiredHeaders },
          body: payload.body,
          signal,
        }),
    );
    if (!putResponse.ok) {
      throw await apiErrorFromResponse(putResponse, { method: "PUT" });
    }
    return await withTimeout(
      30_000,
      async (signal) => await this.completeFileUpload(workspaceId, upload.uploadId, { signal }),
    );
  }

  async listFiles(
    workspaceId: string,
    options: import("./types").FileListRequest = {},
  ): Promise<import("./types").FileListResponse> {
    const query = new URLSearchParams();
    if (options.scope) query.set("scope", options.scope);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/files${query.size ? `?${query}` : ""}`,
    );
  }

  /**
   * Change who can open a file: everyone in the workspace, or only you (Only
   * me). Only the file's owner can.
   */
  async updateFileVisibility(
    workspaceId: string,
    fileId: string,
    request: UpdateFileVisibilityRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<UpdateFileVisibilityResponse> {
    return await this.requestJson<UpdateFileVisibilityResponse>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/files/${encodeURIComponent(fileId)}/visibility`,
      request,
      undefined,
      options,
    );
  }

  /**
   * Change where your Only me file works besides the workspace that stores it
   * and your Personal workspace: your other workspaces of this organization,
   * or all of them (null). It stays Only me in each. Only the file's owner
   * can, from the workspace that stores it.
   */
  async updateFileReach(
    workspaceId: string,
    fileId: string,
    request: UpdateFileReachRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<UpdateFileReachResponse> {
    return await this.requestJson<UpdateFileReachResponse>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/files/${encodeURIComponent(fileId)}/reach`,
      request,
      undefined,
      options,
    );
  }

  async getFile(
    workspaceId: string,
    fileId: string,
    options: OpenGeniRequestOptions & { sessionId?: string | undefined } = {},
  ): Promise<FileAsset> {
    return await this.requestJson<FileAsset>(
      "GET",
      `/v1/workspaces/${workspaceId}/files/${fileId}${options.sessionId ? `?sessionId=${encodeURIComponent(options.sessionId)}` : ""}`,
      undefined,
      {},
      options,
    );
  }

  /** Resolve a UUID artifact link through one authenticated workspace lookup. */
  async resolveArtifactLink(
    workspaceId: string,
    artifactId: string,
    options: OpenGeniRequestOptions & { sessionId?: string | undefined } = {},
  ): Promise<ArtifactLinkResolution> {
    const client = options.sessionId
      ? this.withHeaders({ "x-opengeni-session-id": options.sessionId })
      : this;
    return client.requestJson<ArtifactLinkResolution>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/artifact-catalog/${encodeURIComponent(artifactId)}/resolve${options.sessionId ? `?sessionId=${encodeURIComponent(options.sessionId)}` : ""}`,
      undefined,
      undefined,
      options,
    );
  }

  /** Read provider-neutral retained evidence metadata; never returns a storage location. */
  async getRetainedArtifact(
    workspaceId: string,
    artifactId: string,
  ): Promise<RetainedArtifactMetadata> {
    return await this.requestJson<RetainedArtifactMetadata>(
      "GET",
      `/v1/workspaces/${workspaceId}/artifacts/${artifactId}`,
    );
  }

  /**
   * Read at most one authenticated retained-evidence range from the API. This
   * deliberately does not use the ordinary signed file-download URL.
   */
  async getRetainedArtifactContent(
    workspaceId: string,
    artifactId: string,
    options: RetainedArtifactContentOptions = {},
  ): Promise<RetainedArtifactContent> {
    return await this.getRetainedArtifactContentAtPath(
      `/v1/workspaces/${workspaceId}/artifacts/${artifactId}/content`,
      options,
    );
  }

  async getSessionRetainedArtifact(
    workspaceId: string,
    sessionId: string,
    artifactId: string,
  ): Promise<RetainedArtifactMetadata> {
    return await this.requestJson<RetainedArtifactMetadata>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/artifacts/${artifactId}`,
    );
  }

  async getSessionRetainedArtifactContent(
    workspaceId: string,
    sessionId: string,
    artifactId: string,
    options: RetainedArtifactContentOptions = {},
  ): Promise<RetainedArtifactContent> {
    return await this.getRetainedArtifactContentAtPath(
      `${sessionPath(workspaceId, sessionId)}/artifacts/${artifactId}/content`,
      options,
    );
  }

  /** Assemble one permanent image or file artifact from bounded authenticated ranges. */
  async downloadRetainedArtifact(
    workspaceId: string,
    artifact: RetainedArtifactReference,
    options: RetainedArtifactDownloadOptions = {},
  ): Promise<RetainedArtifactDownload> {
    assertRetainedWorkspaceArtifactReceipt(workspaceId, artifact);
    const bytes = await this.downloadRetainedArtifactBytes(artifact, options);
    return { artifact, bytes };
  }

  /** Mint a short-lived, zero-copy browser source for a validated workspace artifact. */
  async createRetainedArtifactDownloadUrl(
    workspaceId: string,
    artifact: RetainedArtifactReference,
    options: OpenGeniRequestOptions = {},
  ): Promise<FileDownloadUrlResponse> {
    assertRetainedWorkspaceArtifactReceipt(workspaceId, artifact);
    const download = await this.createFileDownloadUrl(workspaceId, artifact.artifactId, options);
    assertSafeArtifactDownloadUrl(download);
    return download;
  }

  /** Assemble one retained screenshot from bounded authenticated API ranges. */
  async downloadRetainedScreenshot(
    workspaceId: string,
    sessionId: string,
    artifactId: string,
    options: RetainedScreenshotDownloadOptions = {},
  ): Promise<RetainedScreenshotDownload> {
    const metadata = await this.getSessionRetainedArtifact(workspaceId, sessionId, artifactId);
    if (!metadata.available) return { metadata, bytes: null };
    const supportedScreenshot =
      (metadata.kind === "computer_screenshot" || metadata.kind === "browser_screenshot") &&
      ["image/png", "image/jpeg", "image/webp"].includes(metadata.contentType);
    if (
      !supportedScreenshot ||
      !metadata.dimensions ||
      metadata.originalBytes <= 0 ||
      metadata.originalBytes > COMPUTER_SCREENSHOT_MAX_BYTES
    ) {
      throw invalidApiResponseError("retained screenshot metadata is invalid");
    }
    const bytes = await this.downloadRetainedArtifactBytes(metadata, options);
    return { metadata, bytes };
  }

  private async downloadRetainedArtifactBytes(
    artifact: RetainedArtifactReference,
    options: RetainedArtifactDownloadOptions,
  ): Promise<Uint8Array> {
    const maxRetries = options.maxRetries ?? 2;
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 3) {
      throw new RangeError("retained artifact maxRetries must be an integer from 0 to 3");
    }
    const bytes = new Uint8Array(artifact.originalBytes);
    const pageBytes = Math.min(artifact.retrieval.maxRangeBytes, RETAINED_OUTPUT_MAX_PAGE_BYTES);
    if (!Number.isSafeInteger(pageBytes) || pageBytes <= 0) {
      throw invalidApiResponseError("retained artifact range metadata is invalid");
    }
    for (let start = 0; start < bytes.byteLength; start += pageBytes) {
      options.signal?.throwIfAborted();
      const end = Math.min(start + pageBytes, bytes.byteLength) - 1;
      let page: RetainedArtifactContent | null = null;
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        try {
          page = await this.getRetainedArtifactContentAtPath(artifact.retrieval.path, {
            range: `bytes=${start}-${end}`,
            ...(options.signal ? { signal: options.signal } : {}),
          });
          break;
        } catch (error) {
          options.signal?.throwIfAborted();
          if (
            attempt >= maxRetries ||
            (error instanceof OpenGeniApiError && error.status >= 400 && error.status < 500)
          ) {
            throw error;
          }
        }
      }
      if (!page) throw invalidApiResponseError("retained artifact range retry exhausted");
      const expectedLength = end - start + 1;
      if (
        page.status !== 206 ||
        page.contentType !== artifact.contentType ||
        page.contentLength !== expectedLength ||
        page.contentRange !== `bytes ${start}-${end}/${artifact.originalBytes}`
      ) {
        throw invalidApiResponseError("retained artifact range response is invalid");
      }
      bytes.set(page.bytes, start);
    }
    if ((await sha256Hex(bytes)) !== artifact.sha256) {
      throw invalidApiResponseError("retained artifact checksum mismatch");
    }
    return bytes;
  }

  private async getRetainedArtifactContentAtPath(
    path: string,
    options: RetainedArtifactContentOptions,
  ): Promise<RetainedArtifactContent> {
    if (options.range && (options.range.length > 128 || /[^\x20-\x7e]/.test(options.range))) {
      throw new RangeError("retained artifact range must be at most 128 printable ASCII bytes");
    }
    const correlationId = crypto.randomUUID();
    const response = await this.fetchImpl(this.url(path), {
      method: "GET",
      headers: {
        ...this.headers(correlationId),
        Accept: "application/octet-stream",
        ...(options.range ? { Range: options.range } : {}),
      },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    try {
      assertApiContractResponse(response, this.apiContractStrict);
    } catch (error) {
      await cancelResponseBody(response, "retained artifact API contract mismatch");
      throw error;
    }
    if (!response.ok) {
      throw await apiErrorFromResponse(response, {
        method: "GET",
        correlationId,
      });
    }
    if (response.status !== 200 && response.status !== 206) {
      await cancelResponseBody(response, "unexpected retained artifact response status");
      throw new OpenGeniApiError(response.status, "unexpected retained artifact response status");
    }
    if (response.headers.get("accept-ranges") !== "bytes") {
      await cancelResponseBody(response, "retained artifact response omitted byte-range support");
      throw invalidApiResponseError("retained artifact response omitted byte-range support");
    }
    let declaredLength: number | null;
    try {
      declaredLength = parseBoundedContentLength(response.headers.get("content-length"));
    } catch (error) {
      await cancelResponseBody(response, "invalid retained artifact content-length");
      throw error;
    }
    const bytes = await readBoundedResponseBytes(
      response,
      RETAINED_OUTPUT_MAX_PAGE_BYTES,
      declaredLength,
    );
    return {
      bytes,
      status: response.status,
      contentType: response.headers.get("content-type") ?? "application/octet-stream",
      contentLength: bytes.byteLength,
      contentRange: response.headers.get("content-range"),
      acceptRanges: "bytes",
    };
  }

  /** Mint a short-lived signed download URL for a ready file. */
  async createFileDownloadUrl(
    workspaceId: string,
    fileId: string,
    options: OpenGeniRequestOptions & { sessionId?: string | undefined } = {},
  ): Promise<FileDownloadUrlResponse> {
    return await this.requestJson<FileDownloadUrlResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/files/${fileId}/download-url${options.sessionId ? `?sessionId=${encodeURIComponent(options.sessionId)}` : ""}`,
      undefined,
      {},
      options,
    );
  }
}

/** The workspace's GitHub App: repositories, branches, installations and action policies. @internal */
class GithubApi extends FilesApi {
  /** GitHub App server configuration plus truthful workspace binding status. */
  async getGitHubApp(
    workspaceId: string,
    options: { returnPath?: string } = {},
  ): Promise<GitHubAppInfo> {
    return await this.requestJson<GitHubAppInfo>(
      "GET",
      `/v1/workspaces/${workspaceId}/github/app`,
      undefined,
      options.returnPath ? { returnPath: options.returnPath } : undefined,
    );
  }

  /** Build the GitHub owner-consent entry URL for fresh workspace-bound state. */
  githubConnectUrl(workspaceId: string, state: string): string {
    return this.url(`/v1/workspaces/${workspaceId}/github/connect`, { state });
  }

  async listGitHubRepositories(workspaceId: string): Promise<GitHubRepositoriesResponse> {
    return await this.requestJson<GitHubRepositoriesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/github/repositories`,
    );
  }

  /** Effective confirmation policy for each GitHub identity available to this caller. */
  async getGitHubActionPolicies(workspaceId: string): Promise<GitHubActionPoliciesResponse> {
    return await this.requestJson<GitHubActionPoliciesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/github/action-policies`,
    );
  }

  /** Change one GitHub action group without broadening review or merge policy. */
  async updateGitHubActionPolicy(
    workspaceId: string,
    request: UpdateGitHubActionPolicyRequest,
  ): Promise<GitHubActionPolicyActorState> {
    return await this.requestJson<GitHubActionPolicyActorState>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/github/action-policies`,
      request,
    );
  }

  /** Re-sync the installation's repository list from GitHub. */
  async syncGitHubRepositories(workspaceId: string): Promise<GitHubRepositoriesResponse> {
    return await this.requestJson<GitHubRepositoriesResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/github/repositories/sync`,
    );
  }

  /** Remove one workspace binding without uninstalling the GitHub App itself. */
  async unlinkGitHubInstallation(workspaceId: string, installationId: number): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/workspaces/${workspaceId}/github/installations/${installationId}`,
    );
  }

  /** Build a GitHub App manifest + the GitHub URL to submit it to. */
  async createGitHubAppManifest(
    workspaceId: string,
    request: CreateGitHubAppManifestRequest = {},
  ): Promise<CreateGitHubAppManifestResponse> {
    return await this.requestJson<CreateGitHubAppManifestResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/github/app-manifest`,
      request,
    );
  }
}

/** Session goals and their revisions. @internal */
class GoalsApi extends GithubApi {
  /** The session's goal. 404s when the session never had one. */
  async getGoal(
    workspaceId: string,
    sessionId: string,
    options: SharedSessionReadOptions = {},
  ): Promise<SessionGoal> {
    const path = `${sessionPath(workspaceId, sessionId)}/goal`;
    return await this.sharedRead(
      path,
      (signal) => this.requestJson<SessionGoal>("GET", path, undefined, {}, { signal }),
      options,
    );
  }

  /**
   * The session's goal, or `null` when the session has none. Unlike
   * {@link getGoal}, a goal-less session is a successful read (`?absent=null`
   * answers 200 `null`), so browsers log no failed request. Servers that
   * predate the opt-in ignore it and still answer 404; a missing session is
   * always a 404.
   */
  async findGoal(
    workspaceId: string,
    sessionId: string,
    options: SharedSessionReadOptions = {},
  ): Promise<SessionGoal | null> {
    const path = `${sessionPath(workspaceId, sessionId)}/goal`;
    const query = { absent: "null" };
    return await this.sharedRead(
      `${path}?absent=null`,
      (signal) =>
        this.requestJson<SessionGoal | null>("GET", path, undefined, query, {
          signal,
        }),
      options,
    );
  }

  async updateGoal(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionGoalRequest,
  ): Promise<SessionGoal> {
    return await this.requestJson<SessionGoal>(
      "PATCH",
      `${sessionPath(workspaceId, sessionId)}/goal`,
      request,
    );
  }

  async listGoalRevisions(workspaceId: string, sessionId: string): Promise<SessionGoalRevision[]> {
    return await this.requestJson<SessionGoalRevision[]>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/goal/revisions`,
    );
  }

  async listGoalRevisionPage(
    workspaceId: string,
    sessionId: string,
    options: ListSessionGoalRevisionsOptions = {},
  ): Promise<ListSessionGoalRevisionsResponse> {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.before !== undefined) query.set("before", options.before);
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return await this.requestJson<ListSessionGoalRevisionsResponse>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/goal/revisions/page${suffix}`,
    );
  }

  async rejectGoalRevision(
    workspaceId: string,
    sessionId: string,
    revisionId: string,
    request: RejectSessionGoalRevisionRequest,
  ): Promise<RejectSessionGoalRevisionResponse> {
    return await this.requestJson<RejectSessionGoalRevisionResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/goal/revisions/${revisionId}/reject`,
      request,
    );
  }

  async rollbackGoalRevision(
    workspaceId: string,
    sessionId: string,
    revisionId: string,
    request: RollbackSessionGoalRevisionRequest,
  ): Promise<SessionGoal> {
    return await this.requestJson<SessionGoal>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/goal/revisions/${revisionId}/rollback`,
      request,
    );
  }

  async applyGoalRevision(
    workspaceId: string,
    sessionId: string,
    revisionId: string,
    request: ApplySessionGoalRevisionRequest,
  ): Promise<SessionGoal> {
    return await this.requestJson<SessionGoal>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/goal/revisions/${revisionId}/apply`,
      request,
    );
  }

  async deleteGoal(workspaceId: string, sessionId: string): Promise<void> {
    await this.requestVoid("DELETE", `${sessionPath(workspaceId, sessionId)}/goal`);
  }

  /** Pause the goal loop: the session stops self-continuing until resumed. */
  async pauseGoal(
    workspaceId: string,
    sessionId: string,
    options: { rationale?: string } = {},
  ): Promise<SessionGoal> {
    return await this.updateGoal(workspaceId, sessionId, {
      status: "paused",
      ...(options.rationale !== undefined ? { rationale: options.rationale } : {}),
    });
  }

  /** Resume a paused goal: resets counters and re-arms the continuation loop. */
  async resumeGoal(workspaceId: string, sessionId: string): Promise<SessionGoal> {
    return await this.updateGoal(workspaceId, sessionId, { status: "active" });
  }
}

/** The inbox, notification settings and MCP connection requests. @internal */
class InboxApi extends GoalsApi {
  /**
   * How many things in this workspace need the caller (connections to sign in
   * to again, automations that are failing), each counting only what the
   * caller may fix. Servers that predate it answer 404.
   */
  async getWorkspaceAttentionCounts(workspaceId: string): Promise<WorkspaceAttentionCounts> {
    return await this.requestJson<WorkspaceAttentionCounts>(
      "GET",
      `/v1/workspaces/${workspaceId}/attention-counts`,
    );
  }

  /** The pending sign-in an agent started; read by the web app's sign-in page. */
  async getMcpConnectionRequest(requestToken: string): Promise<McpConnectionRequest> {
    return await this.requestJson<McpConnectionRequest>(
      "GET",
      `/v1/mcp-connections/requests/${encodeURIComponent(requestToken)}`,
    );
  }

  /** Allow or deny an agent's sign-in. Returns where to send the browser next. */
  async answerMcpConnectionRequest(
    requestToken: string,
    decision: McpConnectionDecision,
  ): Promise<{ redirectTo: string }> {
    return await this.requestJson<{ redirectTo: string }>(
      "POST",
      `/v1/mcp-connections/requests/${encodeURIComponent(requestToken)}`,
      decision,
    );
  }

  /**
   * What waits on the signed-in person across their workspaces, newest first.
   * Pass a workspace to see only its items.
   */
  async listInbox(options: { workspaceId?: string } = {}): Promise<ListInboxResponse> {
    const query = options.workspaceId
      ? `?workspaceId=${encodeURIComponent(options.workspaceId)}`
      : "";
    return await this.requestJson<ListInboxResponse>("GET", `/v1/inbox${query}`);
  }

  /** Mark an item seen, snooze it, or dismiss it. */
  async updateInboxItem(itemId: InboxItem["id"], input: UpdateInboxItemInput): Promise<void> {
    await this.requestJson<unknown>(
      "PATCH",
      `/v1/inbox/items/${encodeURIComponent(itemId)}`,
      input,
    );
  }

  async getInboxSettings(): Promise<InboxSettings> {
    return await this.requestJson<InboxSettings>("GET", "/v1/inbox/settings");
  }

  async updateInboxSettings(input: InboxSettings): Promise<InboxSettings> {
    return await this.requestJson<InboxSettings>("PUT", "/v1/inbox/settings", input);
  }

  /** Whether other members' agents may notify the signed-in person in this workspace. */
  async getMemberNotifications(workspaceId: string): Promise<MemberNotificationsSetting> {
    return await this.requestJson<MemberNotificationsSetting>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/inbox/member-notifications`,
    );
  }

  /** Let other members' agents notify the signed-in person in this workspace, or stop them. */
  async updateMemberNotifications(
    workspaceId: string,
    input: MemberNotificationsSetting,
  ): Promise<MemberNotificationsSetting> {
    return await this.requestJson<MemberNotificationsSetting>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/inbox/member-notifications`,
      input,
    );
  }

  /** Whether the signed-in person muted this session's replies. */
  async getSessionInboxMute(workspaceId: string, sessionId: string): Promise<SessionInboxMute> {
    return await this.requestJson<SessionInboxMute>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/inbox-mute`,
    );
  }

  /**
   * Mute or unmute this session's replies for the signed-in person. Its
   * notifications, questions and approvals still arrive.
   */
  async setSessionInboxMute(
    workspaceId: string,
    sessionId: string,
    input: SessionInboxMute,
  ): Promise<SessionInboxMute> {
    return await this.requestJson<SessionInboxMute>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/inbox-mute`,
      input,
    );
  }
}

/** Usage and cost insights for a workspace or an organization. @internal */
class InsightsApi extends InboxApi {
  async getWorkspaceInsights(
    workspaceId: string,
    options: {
      range?: InsightsRange;
      provider?: string;
      model?: string;
      rootSessionId?: string;
      sessionId?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<WorkspaceInsightsResponse> {
    return await this.requestJson<WorkspaceInsightsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/insights`,
      undefined,
      {
        range: options.range ?? "week",
        ...(options.provider !== undefined ? { provider: options.provider } : {}),
        ...(options.model !== undefined ? { model: options.model } : {}),
        ...(options.rootSessionId !== undefined ? { rootSessionId: options.rootSessionId } : {}),
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      },
      { signal: options.signal },
    );
  }

  /** Shared usage under the existing workspace access gate. */
  async getWorkspaceInsightsSiteUsage(
    workspaceId: string,
    options: Partial<InsightsSiteUsageQuery> = {},
    requestOptions: OpenGeniRequestOptions = {},
  ): Promise<InsightsSiteUsageResponse> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/insights/sites`,
      undefined,
      { range: options.range ?? "month" },
      requestOptions,
    );
  }

  /** Shared usage under the existing workspace access gate. */
  async getWorkspaceInsightsUsage(
    workspaceId: string,
    options: WorkspaceInsightsUsageOptions = {},
    requestOptions: OpenGeniRequestOptions = {},
  ): Promise<InsightsUsageResponse> {
    return await this.requestJson(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/insights/usage${insightsUsageQueryString(options)}`,
      undefined,
      {},
      requestOptions,
    );
  }

  /** Shared usage under the existing organization access gate. */
  async getOrganizationInsightsUsage(
    accountId: string,
    options: OrganizationInsightsUsageOptions = {},
    requestOptions: OpenGeniRequestOptions = {},
  ): Promise<InsightsUsageResponse> {
    return await this.requestJson(
      "GET",
      `/v1/organizations/${encodeURIComponent(accountId)}/insights/usage${insightsUsageQueryString(options)}`,
      undefined,
      {},
      requestOptions,
    );
  }

  /** Visible calls only; a filter never grants access to hidden call facts. */
  async listInsightsCalls(
    scope: Extract<InsightsCallsScope, { kind: "workspace" }>,
    options?: WorkspaceInsightsCallsOptions,
    requestOptions?: OpenGeniRequestOptions,
  ): Promise<InsightsCallsResponse>;
  async listInsightsCalls(
    scope: Extract<InsightsCallsScope, { kind: "organization" }>,
    options?: OrganizationInsightsCallsOptions,
    requestOptions?: OpenGeniRequestOptions,
  ): Promise<InsightsCallsResponse>;
  async listInsightsCalls(
    scope: InsightsCallsScope,
    options: OrganizationInsightsCallsOptions = {},
    requestOptions: OpenGeniRequestOptions = {},
  ): Promise<InsightsCallsResponse> {
    const path =
      scope.kind === "workspace"
        ? `/v1/workspaces/${encodeURIComponent(scope.workspaceId)}/insights/calls`
        : `/v1/organizations/${encodeURIComponent(scope.accountId)}/insights/calls`;
    return await this.requestJson(
      "GET",
      `${path}${insightsUsageQueryString(options)}`,
      undefined,
      {},
      requestOptions,
    );
  }
}

/** Workspace, organization and personal instructions, and agent learning settings. @internal */
class InstructionsApi extends InsightsApi {
  /** The organization instructions every agent in the organization follows (owners and admins). */
  async getOrganizationInstructionPolicy(
    organizationId: string,
  ): Promise<OrganizationInstructionPolicy> {
    return await this.requestJson<OrganizationInstructionPolicy>(
      "GET",
      `/v1/organizations/${organizationId}/instruction-policy`,
    );
  }

  /** One organization instruction revision with its full text (owners and admins). */
  async getOrganizationInstructionPolicyRevision(
    organizationId: string,
    revisionId: string,
  ): Promise<OrganizationInstructionPolicyRevision> {
    return await this.requestJson<OrganizationInstructionPolicyRevision>(
      "GET",
      `/v1/organizations/${organizationId}/instruction-policy/revisions/${encodeURIComponent(revisionId)}`,
    );
  }

  /**
   * Save and activate the organization instructions (owners and admins, never
   * an agent). Blank text clears them; a stale `expectedActivationVersion` is 409.
   */
  async saveOrganizationInstructionPolicy(
    organizationId: string,
    request: SaveOrganizationInstructionPolicyRequest,
  ): Promise<OrganizationInstructionPolicy> {
    return await this.requestJson<OrganizationInstructionPolicy>(
      "PUT",
      `/v1/organizations/${organizationId}/instruction-policy`,
      request,
    );
  }

  /** Make an earlier organization instruction revision active again (owners and admins). */
  async rollbackOrganizationInstructionPolicy(
    organizationId: string,
    request: RollbackOrganizationInstructionPolicyRequest,
  ): Promise<OrganizationInstructionPolicy> {
    return await this.requestJson<OrganizationInstructionPolicy>(
      "POST",
      `/v1/organizations/${organizationId}/instruction-policy/rollback`,
      request,
    );
  }

  /** Inspect immutable instruction-policy history, active heads, and activation audit evidence. */
  async listWorkspaceInstructionPolicies(
    workspaceId: string,
    options: WorkspaceInstructionPolicyListOptions = {},
  ): Promise<WorkspaceInstructionPolicyListResponse> {
    const params = new URLSearchParams();
    if (options.kind !== undefined) params.set("kind", options.kind);
    if (options.scope !== undefined) params.set("scope", options.scope);
    if (options.roleKey !== undefined) params.set("roleKey", options.roleKey);
    if (options.afterRevision !== undefined) {
      params.set("afterRevision", String(options.afterRevision));
    }
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    const query = params.toString();
    return await this.requestJson<WorkspaceInstructionPolicyListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/instruction-policies${query ? `?${query}` : ""}`,
    );
  }

  /** Inspect the bounded, permission-filtered governed-learning timeline. */
  async getWorkspaceLearningHistory(
    workspaceId: string,
    options: WorkspaceLearningHistoryOptions = {},
  ): Promise<WorkspaceLearningHistoryResponse> {
    const params = new URLSearchParams();
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    const query = params.toString();
    return await this.requestJson<WorkspaceLearningHistoryResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/learning${query ? `?${query}` : ""}`,
    );
  }

  async undoGovernedLearningActivation(
    workspaceId: string,
    activationReceiptId: string,
    request: { operationId?: string } = {},
  ): Promise<GovernedLearningActivationUndoReceipt> {
    return await this.requestJson<GovernedLearningActivationUndoReceipt>(
      "POST",
      `/v1/workspaces/${workspaceId}/learning/activations/${encodeURIComponent(activationReceiptId)}/undo`,
      request,
    );
  }

  async getWorkspaceInstructionPolicyRevision(
    workspaceId: string,
    revisionId: string,
  ): Promise<WorkspaceInstructionPolicyRevision> {
    return await this.requestJson<WorkspaceInstructionPolicyRevision>(
      "GET",
      `/v1/workspaces/${workspaceId}/instruction-policies/${encodeURIComponent(revisionId)}`,
    );
  }

  /**
   * Creates an inactive draft revision. Empty (or blank) content is stored as
   * "" and, once activated, clears the target: prompts get no policy for it,
   * history keeps the earlier versions, and rollback can restore one.
   */
  async createWorkspaceInstructionPolicyDraft(
    workspaceId: string,
    request: CreateWorkspaceInstructionPolicyDraftRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<WorkspaceInstructionPolicyRevision> {
    return await this.requestSessionCommand<WorkspaceInstructionPolicyRevision>(
      "POST",
      `/v1/workspaces/${workspaceId}/instruction-policies/drafts`,
      request,
      options,
    );
  }

  /** List the newest immutable onboarding proposals and their inactive policy drafts. */
  async listWorkspaceInstructionPolicyOnboardingProposals(
    workspaceId: string,
    options: WorkspaceInstructionPolicyOnboardingProposalListOptions = {},
  ): Promise<WorkspaceInstructionPolicyOnboardingProposalListResponse> {
    const params = new URLSearchParams();
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    const query = params.toString();
    return await this.requestJson<WorkspaceInstructionPolicyOnboardingProposalListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/instruction-policies/onboarding-proposals${query ? `?${query}` : ""}`,
    );
  }

  /** Create one draft-only proposal against an exact active-policy baseline. */
  async createWorkspaceInstructionPolicyOnboardingProposal(
    workspaceId: string,
    request: CreateWorkspaceInstructionPolicyOnboardingProposalRequest,
  ): Promise<WorkspaceInstructionPolicyOnboardingProposal> {
    return await this.requestJson<WorkspaceInstructionPolicyOnboardingProposal>(
      "POST",
      `/v1/workspaces/${workspaceId}/instruction-policies/onboarding-proposals`,
      request,
    );
  }

  /** Import the stored legacy workspace override as an inactive charter draft. */
  async importLegacyWorkspaceInstructionPolicyDraft(
    workspaceId: string,
    request: ImportLegacyWorkspaceInstructionPolicyDraftRequest = {},
  ): Promise<WorkspaceInstructionPolicyRevision> {
    return await this.requestJson<WorkspaceInstructionPolicyRevision>(
      "POST",
      `/v1/workspaces/${workspaceId}/instruction-policies/import-legacy`,
      request,
    );
  }

  async diffWorkspaceInstructionPolicyRevisions(
    workspaceId: string,
    request: WorkspaceInstructionPolicyDiffRequest,
  ): Promise<WorkspaceInstructionPolicyDiffResponse> {
    const params = new URLSearchParams({
      fromRevisionId: request.fromRevisionId,
      toRevisionId: request.toRevisionId,
    });
    return await this.requestJson<WorkspaceInstructionPolicyDiffResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/instruction-policies/diff?${params}`,
    );
  }

  async activateWorkspaceInstructionPolicyRevision(
    workspaceId: string,
    revisionId: string,
    request: ActivateWorkspaceInstructionPolicyRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<WorkspaceInstructionPolicyActivationResponse> {
    return await this.requestSessionCommand<WorkspaceInstructionPolicyActivationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/instruction-policies/${encodeURIComponent(revisionId)}/activate`,
      request,
      options,
    );
  }

  async rollbackWorkspaceInstructionPolicyRevision(
    workspaceId: string,
    request: RollbackWorkspaceInstructionPolicyRequest,
  ): Promise<WorkspaceInstructionPolicyActivationResponse> {
    return await this.requestJson<WorkspaceInstructionPolicyActivationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/instruction-policies/rollback`,
      request,
    );
  }

  async getAgentLearningSettings(
    workspaceId: string,
    scope: "workspace" | "personal" | "context",
    source?: AgentLearningContext,
  ): Promise<AgentLearningSettingsRecord> {
    return this.requestJson("POST", `/v1/workspaces/${workspaceId}/agent-learning/read`, {
      scope,
      source,
    });
  }

  async saveAgentLearningSettings(
    workspaceId: string,
    request: SaveAgentLearningSettingsRequest,
  ): Promise<AgentLearningSettingsRecord> {
    return this.requestJson("POST", `/v1/workspaces/${workspaceId}/agent-learning`, request);
  }

  async listAgentLearningOverrides(
    workspaceId: string,
    scope: "workspace" | "personal",
  ): Promise<AgentLearningOverrideRecord[]> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/agent-learning/overrides?scope=${scope}`,
    );
  }

  async reviewAgentInstruction(
    workspaceId: string,
    request: AgentInstructionReviewRequest,
  ): Promise<AgentInstructionReceipt> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/agent-learning/instructions/review`,
      request,
    );
  }

  async listAgentInstructionReviews(
    workspaceId: string,
    cursor?: string,
  ): Promise<AgentInstructionReviewListResponse> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/agent-learning/instructions/reviews${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
  }

  /** The caller's own personal instructions in the workspace. */
  async getPersonalInstructions(workspaceId: string): Promise<PersonalInstructions> {
    return await this.requestJson<PersonalInstructions>(
      "GET",
      `/v1/workspaces/${workspaceId}/personal-instructions`,
    );
  }

  /** Saves the caller's personal instructions; 409 when they changed since `expectedVersion`. */
  async savePersonalInstructions(
    workspaceId: string,
    request: { content: string; expectedVersion: number },
  ): Promise<PersonalInstructions> {
    return await this.requestJson<PersonalInstructions>(
      "PUT",
      `/v1/workspaces/${workspaceId}/personal-instructions`,
      request,
    );
  }

  async listPersonalInstructionHistory(workspaceId: string): Promise<PersonalInstructionHistory> {
    return await this.requestJson<PersonalInstructionHistory>(
      "GET",
      `/v1/workspaces/${workspaceId}/personal-instructions/history`,
    );
  }

  async getPersonalInstructionChange(
    workspaceId: string,
    revisionId: string,
  ): Promise<PersonalInstructionChange> {
    return await this.requestJson<PersonalInstructionChange>(
      "GET",
      `/v1/workspaces/${workspaceId}/personal-instructions/changes/${encodeURIComponent(revisionId)}`,
    );
  }

  /** Undo an applied change while it is current, or apply or dismiss an agent suggestion. */
  async decidePersonalInstructionChange(
    workspaceId: string,
    revisionId: string,
    action: "undo" | "apply" | "dismiss",
  ): Promise<PersonalInstructionChange> {
    return await this.requestJson<PersonalInstructionChange>(
      "POST",
      `/v1/workspaces/${workspaceId}/personal-instructions/changes/${encodeURIComponent(revisionId)}/${action}`,
    );
  }
}

/** API integrations and their facets. @internal */
class IntegrationsApi extends InstructionsApi {
  /** List installed protocol-neutral OpenAPI and GraphQL Integrations. */
  async listApiIntegrations(workspaceId: string): Promise<ListApiIntegrationsResponse> {
    return await this.requestJson<ListApiIntegrationsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations`,
    );
  }

  /** List curated provider definitions without exposing deployment OAuth credentials. */
  async listIntegrationDefinitions(
    workspaceId: string,
  ): Promise<ListIntegrationDefinitionsResponse> {
    return await this.requestJson<ListIntegrationDefinitionsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/definitions`,
    );
  }

  /** Detect and compile an Integration without mutating workspace state. */
  async previewApiIntegration(
    workspaceId: string,
    request: PreviewApiIntegrationRequest,
  ): Promise<ApiIntegrationPreview> {
    return await this.requestJson<ApiIntegrationPreview>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/preview`,
      request,
    );
  }

  /** Start a signed PKCE OAuth flow for a built-in Google or Microsoft definition. */
  async startApiIntegrationOAuth(
    workspaceId: string,
    request: ApiIntegrationOAuthStartRequest,
  ): Promise<OAuthStartResponse> {
    return await this.requestJson<OAuthStartResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/oauth/start`,
      request,
    );
  }

  /** Install only the exact immutable revision and digest accepted in preview. */
  async installApiIntegration(
    workspaceId: string,
    request: InstallApiIntegrationRequest,
  ): Promise<InstalledApiIntegration> {
    return await this.requestJson<InstalledApiIntegration>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/install`,
      request,
    );
  }

  async previewApiIntegrationUninstall(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
  ): Promise<ApiIntegrationUninstallPreview> {
    return await this.requestJson<ApiIntegrationUninstallPreview>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/${encodeURIComponent(capabilityId)}/instances/${encodeURIComponent(instanceKey)}/uninstall-preview`,
    );
  }

  /**
   * Turn the organization's API integration off in this workspace, or back
   * on. It stays managed in the organization's settings.
   */
  async setOrganizationApiIntegrationHere(
    workspaceId: string,
    capabilityId: string,
    request: SetOrganizationApiIntegrationHereRequest,
  ): Promise<OrganizationApiIntegrationHere> {
    return await this.requestJson<OrganizationApiIntegrationHere>(
      "PUT",
      `/v1/workspaces/${workspaceId}/integrations/${encodeURIComponent(capabilityId)}/organization`,
      request,
    );
  }

  /** Remove one Integration instance without deleting its Connection or sibling instances. */
  async uninstallApiIntegration(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
    request: UninstallApiIntegrationRequest,
  ): Promise<UninstallApiIntegrationResult> {
    return await this.requestJson<UninstallApiIntegrationResult>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/integrations/${encodeURIComponent(capabilityId)}/instances/${encodeURIComponent(instanceKey)}`,
      request,
    );
  }

  /** List immutable provider facets and their exact per-account bindings. */
  async listIntegrationFacets(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
  ): Promise<IntegrationInstanceFacetsResponse> {
    return await this.requestJson<IntegrationInstanceFacetsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/${encodeURIComponent(capabilityId)}/instances/${encodeURIComponent(instanceKey)}/facets`,
    );
  }

  /** Configure or OCC-update one adapter-owned facet on an Integration instance. */
  async configureIntegrationFacet(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
    facetKey: string,
    request: UpsertIntegrationFacetRequest,
  ): Promise<IntegrationFacetMutationResult> {
    return await this.requestJson<IntegrationFacetMutationResult>(
      "PUT",
      `/v1/workspaces/${workspaceId}/integrations/${encodeURIComponent(capabilityId)}/instances/${encodeURIComponent(instanceKey)}/facets/${encodeURIComponent(facetKey)}`,
      request,
    );
  }

  /** @deprecated Integration Knowledge sync was removed; the server answers 410. This method goes in the next SDK major. */
  async browseGoogleDriveFacetSource(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
    facetKey: string,
    options: {
      parentId?: string | undefined;
      pageToken?: string | undefined;
    } = {},
  ): Promise<GoogleDriveBrowseResponse> {
    const query = new URLSearchParams();
    if (options.parentId) query.set("parentId", options.parentId);
    if (options.pageToken) query.set("pageToken", options.pageToken);
    const suffix = query.size > 0 ? `?${query}` : "";
    return await this.requestJson<GoogleDriveBrowseResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/${encodeURIComponent(capabilityId)}/instances/${encodeURIComponent(instanceKey)}/facets/${encodeURIComponent(facetKey)}/browse${suffix}`,
    );
  }

  /** @deprecated Integration Knowledge sync was removed; the server answers 410. This method goes in the next SDK major. */
  async saveGoogleDriveFacetSource(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
    facetKey: string,
    request: SaveGoogleDriveIntegrationSourceRequest,
  ): Promise<IntegrationFacetMutationResult> {
    return await this.requestJson<IntegrationFacetMutationResult>(
      "PUT",
      `/v1/workspaces/${workspaceId}/integrations/${encodeURIComponent(capabilityId)}/instances/${encodeURIComponent(instanceKey)}/facets/${encodeURIComponent(facetKey)}/source`,
      request,
    );
  }

  async pauseIntegrationFacet(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
    facetKey: string,
    request: MutateIntegrationFacetRequest,
  ): Promise<IntegrationFacetMutationResult> {
    return await this.mutateIntegrationFacetLifecycle(
      workspaceId,
      capabilityId,
      instanceKey,
      facetKey,
      "pause",
      request,
    );
  }

  async resumeIntegrationFacet(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
    facetKey: string,
    request: MutateIntegrationFacetRequest,
  ): Promise<IntegrationFacetMutationResult> {
    return await this.mutateIntegrationFacetLifecycle(
      workspaceId,
      capabilityId,
      instanceKey,
      facetKey,
      "resume",
      request,
    );
  }

  async removeIntegrationFacet(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
    facetKey: string,
    request: MutateIntegrationFacetRequest,
  ): Promise<IntegrationFacetRemovalResult> {
    return await this.requestJson<IntegrationFacetRemovalResult>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/integrations/${encodeURIComponent(capabilityId)}/instances/${encodeURIComponent(instanceKey)}/facets/${encodeURIComponent(facetKey)}`,
      request,
    );
  }

  private async mutateIntegrationFacetLifecycle(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
    facetKey: string,
    action: "pause" | "resume",
    request: MutateIntegrationFacetRequest,
  ): Promise<IntegrationFacetMutationResult> {
    return await this.requestJson<IntegrationFacetMutationResult>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/${encodeURIComponent(capabilityId)}/instances/${encodeURIComponent(instanceKey)}/facets/${encodeURIComponent(facetKey)}/${action}`,
      request,
    );
  }
}

/** Documents, knowledge entries and their review. @internal */
class KnowledgeApi extends IntegrationsApi {
  async createDocumentBase(
    workspaceId: string,
    request: CreateDocumentBaseRequest,
  ): Promise<DocumentBase> {
    return await this.requestJson<DocumentBase>(
      "POST",
      `/v1/workspaces/${workspaceId}/document-bases`,
      request,
    );
  }

  async getDocumentBase(workspaceId: string, baseId: string): Promise<DocumentBase> {
    return await this.requestJson<DocumentBase>(
      "GET",
      `/v1/workspaces/${workspaceId}/document-bases/${baseId}`,
    );
  }

  /** Index an uploaded file into the base. The file must be `ready`. */
  async addDocument(
    workspaceId: string,
    baseId: string,
    request: AddDocumentRequest,
  ): Promise<Document> {
    return await this.requestJson<Document>(
      "POST",
      `/v1/workspaces/${workspaceId}/document-bases/${baseId}/documents`,
      request,
    );
  }

  async listDocuments(workspaceId: string, baseId: string): Promise<Document[]> {
    return await this.requestJson<Document[]>(
      "GET",
      `/v1/workspaces/${workspaceId}/document-bases/${baseId}/documents`,
    );
  }

  /** Read the immutable source file through the Document's effective authority. */
  async getDocumentOriginalFile(workspaceId: string, documentId: string): Promise<FileAsset> {
    return await this.requestJson<FileAsset>(
      "GET",
      `/v1/workspaces/${workspaceId}/documents/${documentId}/original-file`,
    );
  }

  /**
   * Drop raw text or an already-uploaded file into the workspace's Default
   * base. When curation is enabled, it may name, summarize, categorize, and
   * (confidence permitting) file the document into the best-matching base;
   * provider=none leaves caller metadata and Default placement unchanged.
   */
  async createKnowledgeDrop(
    workspaceId: string,
    request: CreateKnowledgeDropRequest,
  ): Promise<Document> {
    return await this.requestJson<Document>(
      "POST",
      `/v1/workspaces/${workspaceId}/knowledge/drops`,
      request,
    );
  }

  /**
   * Move a document (and its indexed chunks) to another base. With no
   * targetBaseId, applies the document's stored curation suggestion.
   */
  async moveDocument(
    workspaceId: string,
    documentId: string,
    request: MoveDocumentRequest = {},
  ): Promise<Document> {
    return await this.requestJson<Document>(
      "POST",
      `/v1/workspaces/${workspaceId}/documents/${documentId}/move`,
      request,
    );
  }

  /**
   * Delete a document from a base. Removes the document row and its indexed
   * chunks while leaving the uploaded file asset available for other uses.
   */
  async deleteDocument(workspaceId: string, baseId: string, documentId: string): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/workspaces/${workspaceId}/document-bases/${baseId}/documents/${documentId}`,
    );
  }

  /** Unified retained sources, findings and groups. Only published entries are returned by default. */
  async listKnowledgeEntries(
    workspaceId: string,
    request: KnowledgeEntryListRequest = {},
  ): Promise<KnowledgeEntryListResponse> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/knowledge/entries/search`,
      request,
    );
  }

  async getKnowledgeEntry(
    workspaceId: string,
    entryId: string,
    options: {
      revisionId?: string;
      view?: "published" | "needs_review" | "archived" | "rejected";
    } = {},
  ): Promise<KnowledgeEntryRecord> {
    const search = new URLSearchParams();
    if (options.revisionId !== undefined) search.set("revisionId", options.revisionId);
    if (options.view !== undefined) search.set("view", options.view);
    const query = search.toString();
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/knowledge/entries/${entryId}${query ? `?${query}` : ""}`,
    );
  }

  /** Open the original file associated with an accessible retained source revision. */
  async createKnowledgeFileDownloadUrl(
    workspaceId: string,
    entryId: string,
    revisionId?: string,
  ): Promise<KnowledgeOriginalFileDownload> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/knowledge/entries/${entryId}/file/download-url`,
      revisionId ? { revisionId } : {},
    );
  }

  async saveKnowledgeEntry(
    workspaceId: string,
    request: KnowledgeEntrySaveRequest,
  ): Promise<KnowledgeEntryWriteReceipt> {
    return this.requestJson("POST", `/v1/workspaces/${workspaceId}/knowledge/entries`, request);
  }

  async reviewKnowledgeEntry(
    workspaceId: string,
    request: KnowledgeEntryReviewRequest,
  ): Promise<KnowledgeEntryWriteReceipt> {
    const { entryId, ...body } = request;
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/knowledge/entries/${entryId}/review`,
      body,
    );
  }

  async listKnowledgeReviewBatches(
    workspaceId: string,
    options: KnowledgeReviewBatchListRequest = {},
  ): Promise<KnowledgeReviewBatchListResponse> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(options))
      if (value !== undefined) query.set(key, String(value));
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/knowledge/review-groups?${query}`,
    );
  }

  /** Atomically review up to 100 selected entries, including their pending dependencies. */
  async reviewKnowledgeEntries(
    workspaceId: string,
    request: KnowledgeEntryBatchReviewRequest,
  ): Promise<{ receipts: KnowledgeEntryWriteReceipt[] }> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/knowledge/entries/review`,
      request,
    );
  }

  async listKnowledgeEntryHistory(
    workspaceId: string,
    entryId: string,
    beforeRevision?: number,
  ): Promise<{
    entries: KnowledgeEntryListResponse["entries"];
    beforeRevision: number | null;
  }> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/knowledge/entries/${entryId}/history${beforeRevision ? `?beforeRevision=${beforeRevision}` : ""}`,
    );
  }

  async restoreKnowledgeEntry(
    workspaceId: string,
    request: KnowledgeEntryRestoreRequest,
  ): Promise<KnowledgeEntryWriteReceipt> {
    const { entryId, ...body } = request;
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/knowledge/entries/${entryId}/restore`,
      body,
    );
  }

  async archiveKnowledgeEntry(
    workspaceId: string,
    entryId: string,
    request: {
      operationId: string;
      expectedVersion: number;
    },
  ): Promise<KnowledgeEntryWriteReceipt> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/knowledge/entries/${entryId}/archive`,
      request,
    );
  }

  /** Where an organization or personal Knowledge entry works besides the
   * workspace it was added in, and whether the caller may change it. */
  async getKnowledgeEntryReach(
    workspaceId: string,
    entryId: string,
  ): Promise<KnowledgeEntryReachRecord> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/knowledge/entries/${encodeURIComponent(entryId)}/reach`,
    );
  }

  /** Choose where an entry works. Organization: every shared workspace
   * (`null`) or the listed ones, plus members' Personal workspaces when
   * switched on. Personal: the owner's listed workspaces, or all (`null`). */
  async updateKnowledgeEntryReach(
    workspaceId: string,
    entryId: string,
    reach: KnowledgeEntryReach,
  ): Promise<KnowledgeEntryReachRecord> {
    return this.requestJson(
      "PUT",
      `/v1/workspaces/${workspaceId}/knowledge/entries/${encodeURIComponent(entryId)}/reach`,
      reach,
    );
  }
}

/** Connected machines: enrollment, metrics, audience and updates. @internal */
class MachinesApi extends KnowledgeApi {
  /**
   * List the workspace's machines (the Machines dashboard). Each enrolled
   * selfhosted machine carries its derived state + latest metrics +
   * sharedSessionCount. Pass `sessionId` for an in-session view, which adds the
   * session's synthetic Modal group box + the active-sandbox pointer.
   */
  async listMachines(
    workspaceId: string,
    options: { sessionId?: string; signal?: AbortSignal } = {},
  ): Promise<MachinesResponse> {
    return await this.requestJson<MachinesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/machines`,
      undefined,
      {
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      },
      { signal: options.signal },
    );
  }

  /** Ask one authoritative Connected Machine runner to drain accepted work and
   * install the exact signed version promoted for its channel. Progress is read
   * from `listMachines`; completion requires the successor build identity. */
  async updateMachineAgent(
    workspaceId: string,
    enrollmentId: string,
  ): Promise<UpdateMachineAgentResponse> {
    return await this.requestJson<UpdateMachineAgentResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/machines/${enrollmentId}/update`,
    );
  }

  /** Turn screen control on for one connected machine, in place: the consent is
   * recorded and the live agent refreshes its own credentials. Safe to repeat. */
  async enableMachineScreenControl(
    workspaceId: string,
    enrollmentId: string,
  ): Promise<EnableMachineScreenControlResponse> {
    return await this.requestJson<EnableMachineScreenControlResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/machines/${enrollmentId}/screen-control`,
      {},
    );
  }

  /** Open one macOS Privacy & Security pane on a connected Mac, so the person
   * only has to flip the permission for Opengeni. */
  async openMachinePrivacySettings(
    workspaceId: string,
    enrollmentId: string,
    input: OpenMachinePrivacySettingsRequest,
  ): Promise<OpenMachinePrivacySettingsResponse> {
    return await this.requestJson<OpenMachinePrivacySettingsResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/machines/${enrollmentId}/privacy-settings`,
      input,
    );
  }

  /** List what changing who can use a Connected Machine (Workspace or Only me)
   * would affect, with the given chat choices applied. Reads only. */
  async previewMachineAudience(
    workspaceId: string,
    enrollmentId: string,
    input: MachineAudiencePreviewRequest,
  ): Promise<MachineAudiencePreview> {
    return await this.requestJson<MachineAudiencePreview>(
      "POST",
      `/v1/workspaces/${workspaceId}/machines/${enrollmentId}/audience/preview`,
      input,
    );
  }

  /** Change who can use a Connected Machine in place, at the previewed
   * generation. The machine keeps its sandbox ID, credentials and connection.
   * A 409 means something changed or still needs a decision: preview again. */
  async changeMachineAudience(
    workspaceId: string,
    enrollmentId: string,
    input: ChangeMachineAudienceRequest,
  ): Promise<ChangeMachineAudienceResponse> {
    return await this.requestJson<ChangeMachineAudienceResponse>(
      "PUT",
      `/v1/workspaces/${workspaceId}/machines/${enrollmentId}/audience`,
      input,
    );
  }

  /** Change where an organization Connected Machine works: every shared
   * workspace (`allowedWorkspaceIds: null`) or chosen ones, plus members'
   * Personal workspaces when switched on. The workspace it was connected from
   * always has it. Organization owners and admins only. */
  async updateMachineReach(
    workspaceId: string,
    enrollmentId: string,
    request: UpdateOrganizationComputeReachRequest,
  ): Promise<OrganizationComputeReachResponse> {
    return await this.requestJson<OrganizationComputeReachResponse>(
      "PUT",
      `/v1/workspaces/${workspaceId}/machines/${enrollmentId}/reach`,
      request,
    );
  }

  /** Every organization Connected Machine, wherever it works, with where each
   * works. Organization owners only; a workspace's machine list holds only
   * the ones that work there. `complete` is false while the server can only
   * list the ones that work in this workspace. */
  async listOrganizationMachines(workspaceId: string): Promise<ListOrganizationMachinesResponse> {
    return await this.requestJson<ListOrganizationMachinesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/organization-machines`,
    );
  }

  /** Revision-fenced update of a Connected Machine's optional command memory
   * policy. Null byte limits preserve unrestricted machine access. */
  async updateMachineOperationPolicy(
    workspaceId: string,
    enrollmentId: string,
    request: UpdateMachineOperationPolicyRequest,
  ): Promise<MachineOperationPolicy> {
    return await this.requestJson<MachineOperationPolicy>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/machines/${enrollmentId}/operation-policy`,
      request,
    );
  }

  /**
   * Read the downsampled (~1/min) metrics series for ONE machine over a time
   * window (default 1h). The samples are oldest-first (a left-to-right chart).
   */
  async machineMetricsSeries(
    workspaceId: string,
    enrollmentId: string,
    options: { window?: "15m" | "1h" | "6h" | "24h" } = {},
  ): Promise<MetricSample[]> {
    const response = await this.requestJson<MachineMetricsSeriesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/machines/${enrollmentId}/metrics/series`,
      undefined,
      { ...(options.window !== undefined ? { window: options.window } : {}) },
    );
    return response.samples;
  }

  /**
   * Remove one connected self-hosted machine enrollment. The control-plane
   * operation works while the agent is offline, revokes future reconnects,
   * retains history, and atomically detaches the sessions that point at it,
   * including ones with a queued, paused or recovering turn (a machine-home
   * session becomes `backend:none`). Only a live machine lease or pending lease
   * recovery remains a typed blocker. `idempotencyKey` is replay-safe.
   */
  async removeEnrollment(
    workspaceId: string,
    enrollmentId: string,
    request: RemoveEnrollmentRequest = {},
  ): Promise<RemoveEnrollmentResponse> {
    return await this.requestJson<RemoveEnrollmentResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/enrollments/${enrollmentId}/revoke`,
      request,
    );
  }

  /**
   * Resolve a pending device-enrollment flow by its user_code for the click-Grant
   * approve page (EnrollmentConsent). NO workspace in the path — the server
   * resolves the workspace from the (globally-unique-among-pending) code, then
   * authorizes the caller against it (enrollments:read). Rejects (404) when the
   * code is unknown/expired OR the caller lacks the grant — the two are
   * indistinguishable by design (no cross-workspace disclosure). Does not consume
   * the request.
   */
  async lookupDeviceEnrollment(userCode: string): Promise<DeviceEnrollmentLookupResponse> {
    return await this.requestJson<DeviceEnrollmentLookupResponse>(
      "POST",
      "/v1/enrollments/device/lookup",
      { userCode },
    );
  }

  /**
   * Approve a pending device-enrollment flow (the LOUD consent step). `allowScreenControl`
   * is the authoritative screen-control consent (whole-machine is mandatory/implicit).
   * Lands an enrollment + a selfhosted sandbox and unblocks the agent's poll.
   */
  async approveDeviceEnrollment(
    workspaceId: string,
    request: DeviceEnrollmentApproveRequest,
  ): Promise<DeviceEnrollmentApproveResponse> {
    return await this.requestJson<DeviceEnrollmentApproveResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/enrollments/device/approve`,
      {
        userCode: request.userCode,
        allowScreenControl: request.allowScreenControl ?? false,
        ...(request.scope ? { scope: request.scope } : {}),
      },
    );
  }

  /** Deny a pending device-enrollment flow (the explicit "no" at the approve page). */
  async denyDeviceEnrollment(
    workspaceId: string,
    request: { userCode: string },
  ): Promise<DeviceEnrollmentDenyResponse> {
    return await this.requestJson<DeviceEnrollmentDenyResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/enrollments/device/deny`,
      { userCode: request.userCode },
    );
  }

  /**
   * Mint a short-TTL headless enroll token (the `oget_` token) for the fleet /
   * non-interactive enroll path. The returned `token` is SECRET — surface it once
   * with a copy-now warning; it cannot be re-read. `allowScreenControl` bakes the
   * screen-control consent into the token. `scope: "user"` connects the signed-in
   * person's own machine; `"workspace"` shares it with the workspace. Omitted, a
   * signed-in teammate without `enrollments:manage` gets `"user"` and everyone
   * else `"workspace"`.
   * Check the response's `scope` before showing a command: an older server ignores
   * the request and mints a workspace-shared token.
   */
  async mintEnrollToken(
    workspaceId: string,
    // The published `{ allowScreenControl }` shape stays in the union so the
    // signature only widens; MintEnrollTokenRequest is its superset.
    request: { allowScreenControl?: boolean } | MintEnrollTokenRequest = {},
  ): Promise<MintEnrollTokenResponse> {
    const scope = "scope" in request ? request.scope : undefined;
    return await this.requestJson<MintEnrollTokenResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/enrollments/token`,
      {
        allowScreenControl: request.allowScreenControl ?? false,
        ...(scope ? { scope } : {}),
      },
    );
  }

  /**
   * Swap a session's active sandbox (the user-authenticated equivalent of the
   * M7 `sandbox_swap` MCP tool). `target` is a `MachineView.sandboxId` from
   * `listMachines`, or "session"/"default" to swap back to the session's own
   * group box. Validation (ownership/liveness/epoch fence) is server-side; the
   * result echoes the resulting pointer (`swapped: false` + `reason` on a
   * rejected target or a lost epoch fence).
   */
  async swapActiveSandbox(
    workspaceId: string,
    sessionId: string,
    request: SwapActiveSandboxRequest,
  ): Promise<SwapActiveSandboxResponse> {
    return await this.requestJson<SwapActiveSandboxResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/active-sandbox`,
      request,
    );
  }
}

/** Video generation settings, policy and operations. @internal */
class MediaGenerationApi extends MachinesApi {
  /** Read the effective workspace policy and executable Seedance capabilities. */
  async getVideoGenerationSettings(
    workspaceId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<WorkspaceVideoGenerationSettings> {
    return await this.requestJson<WorkspaceVideoGenerationSettings>(
      "GET",
      `/v1/workspaces/${workspaceId}/video-generation`,
      undefined,
      {},
      options,
    );
  }

  /** Replace the enabled video models/default under optimistic policy revision control. */
  async updateVideoGenerationPolicy(
    workspaceId: string,
    request: UpdateVideoGenerationPolicyRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<VideoGenerationPolicy> {
    return await this.requestJson<VideoGenerationPolicy>(
      "PUT",
      `/v1/workspaces/${workspaceId}/video-generation/policy`,
      request,
      {},
      options,
    );
  }

  /** Read durable progress for one accepted video generation operation. */
  async getVideoGenerationOperation(
    workspaceId: string,
    operationId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<VideoGenerationOperationSummary> {
    return await this.requestJson<VideoGenerationOperationSummary>(
      "GET",
      `/v1/workspaces/${workspaceId}/video-generation/operations/${operationId}`,
      undefined,
      {},
      options,
    );
  }

  /** Mint a short-lived zero-copy URL for native Range-based video playback. */
  async createVideoArtifactPlaybackSource(
    workspaceId: string,
    artifactId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<VideoArtifactPlaybackSource> {
    const source = await this.requestJson<VideoArtifactPlaybackSource>(
      "POST",
      `/v1/workspaces/${workspaceId}/artifacts/${artifactId}/playback-source`,
      undefined,
      {},
      options,
    );
    assertSafeVideoArtifactPlaybackSource(source, artifactId);
    return source;
  }
}

/** Direct decisions and embeddings with the deployment's models. @internal */
class ModelCallsApi extends MediaGenerationApi {
  /** Typed stateless judgments using the deployment's configured decision model. */
  async decide<Q extends Record<string, DecisionQuestion>>(
    workspaceId: string,
    request: ModelDecisionRequest<Q>,
    options?: OpenGeniRequestOptions,
  ): Promise<ModelDecisionResponse<Q>> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/decisions`,
      request,
      {},
      options,
    );
  }

  /**
   * OpenAI-compatible embeddings on an organization OpenAI or Azure OpenAI
   * embedding model (for example `organization-azure-openai/<deployment>`).
   * The answer is the provider's, unchanged: `data[i].embedding` is a float
   * array, or a base64 string with `encoding_format: "base64"`.
   */
  async embed(
    workspaceId: string,
    request: ModelEmbeddingRequest,
    options?: OpenGeniRequestOptions,
  ): Promise<ModelEmbeddingResponse> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/embeddings`,
      request,
      {},
      options,
    );
  }
}

/** Which models a workspace or organization may use, its defaults and account choices. @internal */
class ModelPolicyApi extends ModelCallsApi {
  /** Read the workspace's hard provider/model allowlist. */
  async getWorkspaceModelAccessPolicy(workspaceId: string): Promise<WorkspaceModelAccessPolicy> {
    return await this.requestJson<WorkspaceModelAccessPolicy>(
      "GET",
      `/v1/workspaces/${workspaceId}/model-policy`,
    );
  }

  /** Remove the workspace's own allowlist so it uses its organization's list as is. */
  async deleteWorkspaceModelAccessPolicy(workspaceId: string): Promise<WorkspaceModelAccessPolicy> {
    return await this.requestJson<WorkspaceModelAccessPolicy>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/model-policy`,
    );
  }

  /** The model defaults every workspace in the organization follows (owners and admins). */
  async getOrganizationModelDefaults(organizationId: string): Promise<OrganizationModelDefaults> {
    return await this.requestJson<OrganizationModelDefaults>(
      "GET",
      `/v1/organizations/${organizationId}/model-defaults`,
    );
  }

  /** Change organization model defaults, field by field (owners and admins). */
  async updateOrganizationModelDefaults(
    organizationId: string,
    request: UpdateOrganizationModelDefaultsRequest,
  ): Promise<OrganizationModelDefaults> {
    return await this.requestJson<OrganizationModelDefaults>(
      "PATCH",
      `/v1/organizations/${organizationId}/model-defaults`,
      request,
    );
  }

  /** Organization model-account settings and locks (owners and admins). */
  async getOrganizationModelAccountSettings(
    organizationId: string,
  ): Promise<OrganizationModelAccountSettings> {
    return await this.requestJson<OrganizationModelAccountSettings>(
      "GET",
      `/v1/organizations/${organizationId}/model-account-settings`,
    );
  }

  /** Change organization model-account settings or locks (owners and admins). */
  async updateOrganizationModelAccountSettings(
    organizationId: string,
    request: UpdateOrganizationModelAccountSettingsRequest,
  ): Promise<OrganizationModelAccountSettings> {
    return await this.requestJson<OrganizationModelAccountSettings>(
      "PATCH",
      `/v1/organizations/${organizationId}/model-account-settings`,
      request,
    );
  }

  /** Every shared workspace's effective model-account settings and their sources (owners and admins). */
  async getModelAccountSettingsOverview(
    organizationId: string,
    options: { after?: string; limit?: number } = {},
  ): Promise<ModelAccountSettingsOverview> {
    const query = new URLSearchParams();
    if (options.after !== undefined) query.set("after", options.after);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    return await this.requestJson<ModelAccountSettingsOverview>(
      "GET",
      `/v1/organizations/${organizationId}/model-account-settings/overview${query.size ? `?${query}` : ""}`,
    );
  }

  /** A workspace's effective model-account settings, sources and overrides. */
  async getWorkspaceModelAccountSettings(
    workspaceId: string,
  ): Promise<WorkspaceModelAccountSettings> {
    return await this.requestJson<WorkspaceModelAccountSettings>(
      "GET",
      `/v1/workspaces/${workspaceId}/model-account-settings`,
    );
  }

  /** Override, or follow again, the organization's unlocked settings (workspace admins). */
  async updateWorkspaceModelAccountSettings(
    workspaceId: string,
    request: UpdateWorkspaceModelAccountSettingsRequest,
  ): Promise<WorkspaceModelAccountSettings> {
    return await this.requestJson<WorkspaceModelAccountSettings>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/model-account-settings`,
      request,
    );
  }

  /** The session's model account, the accounts it may switch to, and the personal settings. */
  async getSessionModelAccount(
    workspaceId: string,
    sessionId: string,
  ): Promise<SessionModelAccountChoiceResponse> {
    return await this.requestJson<SessionModelAccountChoiceResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/sessions/${sessionId}/model-account`,
    );
  }

  /** Choose the session's model account, or `connectionId: null` for automatic selection. */
  async setSessionModelAccount(
    workspaceId: string,
    sessionId: string,
    request: SetSessionModelAccountChoiceRequest,
  ): Promise<SetSessionModelAccountChoiceResponse> {
    return await this.requestJson<SetSessionModelAccountChoiceResponse>(
      "PUT",
      `/v1/workspaces/${workspaceId}/sessions/${sessionId}/model-account`,
      request,
    );
  }

  /**
   * Your own model-account preferences in an organization. For a person (a
   * signed-in browser, or an agent acting as one); other callers get 404.
   */
  async getModelAccountPreferences(organizationId: string): Promise<ModelAccountPreferences> {
    return await this.requestJson<ModelAccountPreferences>(
      "GET",
      `/v1/organizations/${organizationId}/me/model-account-preferences`,
    );
  }

  /**
   * Change your own personal-fallback opt-in in an organization. Only a person
   * can: a same-origin browser, or an agent acting as one with full access.
   */
  async updateModelAccountPreferences(
    organizationId: string,
    request: UpdateModelAccountPreferencesRequest,
  ): Promise<ModelAccountPreferences> {
    return await this.requestJson<ModelAccountPreferences>(
      "PATCH",
      `/v1/organizations/${organizationId}/me/model-account-preferences`,
      request,
    );
  }

  /** Fully replace the workspace's hard provider/model allowlist. */
  async updateWorkspaceModelAccessPolicy(
    workspaceId: string,
    request: UpdateWorkspaceModelAccessPolicyRequest,
  ): Promise<WorkspaceModelAccessPolicy> {
    return await this.requestJson<WorkspaceModelAccessPolicy>(
      "PUT",
      `/v1/workspaces/${workspaceId}/model-policy`,
      request,
    );
  }
}

/** Organization model providers, their keys, endpoints and deployments, and access to them. @internal */
class ModelProvidersApi extends ModelPolicyApi {
  /** Read metadata for one organization-owned model-provider connection. */
  async getOrganizationModelProviderConnection(
    organizationId: string,
    providerKind: OrganizationModelProviderKind,
  ): Promise<OrganizationModelProviderConnection | null> {
    return await this.requestJson<OrganizationModelProviderConnection | null>(
      "GET",
      `/v1/organizations/${organizationId}/model-providers/${providerKind}`,
    );
  }

  /** Connect or rotate one organization-owned provider credential. */
  async upsertOrganizationModelProviderConnection(
    organizationId: string,
    providerKind: OrganizationModelProviderKind,
    request: UpsertOrganizationModelProviderConnectionRequest,
  ): Promise<OrganizationModelProviderConnection> {
    return await this.requestJson<OrganizationModelProviderConnection>(
      "PUT",
      `/v1/organizations/${organizationId}/model-providers/${providerKind}`,
      request,
    );
  }

  /** Revoke one organization-owned provider credential. */
  async revokeOrganizationModelProviderConnection(
    organizationId: string,
    providerKind: OrganizationModelProviderKind,
    request: RevokeOrganizationModelProviderConnectionRequest,
  ): Promise<OrganizationModelProviderConnection> {
    return await this.requestJson<OrganizationModelProviderConnection>(
      "DELETE",
      `/v1/organizations/${organizationId}/model-providers/${providerKind}`,
      request,
    );
  }

  /** List organization-owned exact upstream model slugs. */
  async listOrganizationProviderCustomModels(
    organizationId: string,
    providerKind: OrganizationModelProviderKind,
  ): Promise<OrganizationProviderCustomModelsResponse> {
    return await this.requestJson<OrganizationProviderCustomModelsResponse>(
      "GET",
      `/v1/organizations/${organizationId}/model-providers/${providerKind}/custom-models`,
    );
  }

  /** Add one organization-owned exact upstream model slug. */
  async createOrganizationProviderCustomModel(
    organizationId: string,
    providerKind: OrganizationModelProviderKind,
    request: CreateOrganizationProviderCustomModelRequest,
  ): Promise<OrganizationProviderCustomModel> {
    return await this.requestJson<OrganizationProviderCustomModel>(
      "POST",
      `/v1/organizations/${organizationId}/model-providers/${providerKind}/custom-models`,
      request,
    );
  }

  /** Retire one organization-owned custom model. */
  async deleteOrganizationProviderCustomModel(
    organizationId: string,
    providerKind: OrganizationModelProviderKind,
    customModelId: string,
    request: DeleteOrganizationProviderCustomModelRequest,
  ): Promise<OrganizationProviderCustomModel> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        customModelId,
      )
    ) {
      throw new TypeError("customModelId must be a UUID");
    }
    return await this.requestJson<OrganizationProviderCustomModel>(
      "DELETE",
      `/v1/organizations/${organizationId}/model-providers/${providerKind}/custom-models/${encodeURIComponent(customModelId)}`,
      request,
    );
  }

  /**
   * Set what an organization OpenAI model's or Azure OpenAI deployment's
   * usage costs: the catalogue model it is priced like (an Azure
   * deployment's base model), an explicit rate, or null for unknown.
   */
  async setOrganizationProviderCustomModelListPrice(
    organizationId: string,
    providerKind: "openai" | "azure_openai",
    customModelId: string,
    request: SetOrganizationCustomModelListPriceRequest,
  ): Promise<OrganizationProviderCustomModel> {
    return await this.requestJson<OrganizationProviderCustomModel>(
      "PUT",
      `/v1/organizations/${organizationId}/model-providers/${providerKind}/custom-models/${encodeURIComponent(customModelId)}/list-price`,
      request,
    );
  }

  /**
   * The models this deployment configures itself, each with the price the
   * organization gave it and whether its usage is priced (organization
   * owners and admins).
   */
  async listOrganizationDeploymentModels(
    organizationId: string,
  ): Promise<OrganizationDeploymentModelsResponse> {
    return await this.requestJson<OrganizationDeploymentModelsResponse>(
      "GET",
      `/v1/organizations/${organizationId}/deployment-models`,
    );
  }

  /**
   * Set what the organization's usage of a deployment model costs, while the
   * deployment gives it no price: the catalogue model it is priced like (an
   * Azure deployment's base model), an explicit rate, or null to clear it.
   */
  async setOrganizationDeploymentModelListPrice(
    organizationId: string,
    modelId: string,
    request: SetOrganizationDeploymentModelListPriceRequest,
  ): Promise<OrganizationDeploymentModel> {
    return await this.requestJson<OrganizationDeploymentModel>(
      "PUT",
      `/v1/organizations/${organizationId}/deployment-models/${encodeURIComponent(modelId)}/list-price`,
      request,
    );
  }

  /** List the API keys of the organization's Anthropic API connection (never their values). */
  async listOrganizationAnthropicApiKeys(
    organizationId: string,
  ): Promise<OrganizationAnthropicApiKeysResponse> {
    return await this.requestJson<OrganizationAnthropicApiKeysResponse>(
      "GET",
      `/v1/organizations/${organizationId}/model-providers/anthropic/api-keys`,
    );
  }

  /** Add a further API key to the organization's Anthropic API connection. */
  async addOrganizationAnthropicApiKey(
    organizationId: string,
    request: AddOrganizationAnthropicApiKeyRequest,
  ): Promise<OrganizationAnthropicApiKey> {
    return await this.requestJson<OrganizationAnthropicApiKey>(
      "POST",
      `/v1/organizations/${organizationId}/model-providers/anthropic/api-keys`,
      request,
    );
  }

  /** Rename one further API key of the organization's Anthropic API connection. */
  async updateOrganizationAnthropicApiKey(
    organizationId: string,
    keyId: string,
    request: UpdateOrganizationAnthropicApiKeyRequest,
  ): Promise<OrganizationAnthropicApiKey> {
    return await this.requestJson<OrganizationAnthropicApiKey>(
      "PATCH",
      `/v1/organizations/${organizationId}/model-providers/anthropic/api-keys/${encodeURIComponent(keyId)}`,
      request,
    );
  }

  /** Remove one further API key of the organization's Anthropic API connection. */
  async removeOrganizationAnthropicApiKey(organizationId: string, keyId: string): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/organizations/${organizationId}/model-providers/anthropic/api-keys/${encodeURIComponent(keyId)}`,
    );
  }

  /** Let an API key Anthropic refused for lack of credits serve again. */
  async serveOrganizationAnthropicApiKeyAgain(
    organizationId: string,
    keyId: string,
  ): Promise<OrganizationAnthropicApiKey> {
    return await this.requestJson<OrganizationAnthropicApiKey>(
      "POST",
      `/v1/organizations/${organizationId}/model-providers/anthropic/api-keys/${encodeURIComponent(keyId)}/serve-again`,
    );
  }

  /** List the organization's OpenAI-compatible endpoints and their models. */
  async listOrganizationCompatibleEndpoints(
    organizationId: string,
  ): Promise<OrganizationCompatibleEndpointsResponse> {
    return await this.requestJson<OrganizationCompatibleEndpointsResponse>(
      "GET",
      `/v1/organizations/${organizationId}/model-providers/openai_compatible/endpoints`,
    );
  }

  /**
   * Connect an OpenAI-compatible endpoint with its first model. `apiKey` is
   * optional: omit it for a server that needs none (Ollama, LM Studio).
   */
  async createOrganizationCompatibleEndpoint(
    organizationId: string,
    request: CreateOrganizationCompatibleEndpointRequest,
  ): Promise<OrganizationCompatibleEndpoint> {
    return await this.requestJson<OrganizationCompatibleEndpoint>(
      "POST",
      `/v1/organizations/${organizationId}/model-providers/openai_compatible/endpoints`,
      request,
    );
  }

  /**
   * Replace an OpenAI-compatible endpoint's API key, add one to a keyless
   * endpoint, or with an empty key stop sending one.
   */
  async replaceOrganizationCompatibleEndpointKey(
    organizationId: string,
    connectionId: string,
    request: ReplaceOrganizationCompatibleEndpointKeyRequest,
  ): Promise<OrganizationCompatibleEndpoint> {
    return await this.requestJson<OrganizationCompatibleEndpoint>(
      "PUT",
      `/v1/organizations/${organizationId}/model-providers/openai_compatible/endpoints/${encodeURIComponent(connectionId)}/key`,
      request,
    );
  }

  /** Disconnect an OpenAI-compatible endpoint; its models stop at once. */
  async revokeOrganizationCompatibleEndpoint(
    organizationId: string,
    connectionId: string,
    request: RevokeOrganizationModelProviderConnectionRequest,
  ): Promise<OrganizationCompatibleEndpoint> {
    return await this.requestJson<OrganizationCompatibleEndpoint>(
      "DELETE",
      `/v1/organizations/${organizationId}/model-providers/openai_compatible/endpoints/${encodeURIComponent(connectionId)}`,
      request,
    );
  }

  /**
   * Add a model to an OpenAI-compatible endpoint. The response also carries
   * the model's `reasoning` levels; list the endpoints to read them typed.
   */
  async createOrganizationCompatibleEndpointModel(
    organizationId: string,
    connectionId: string,
    request: CreateOrganizationCompatibleEndpointModelRequest,
  ): Promise<OrganizationProviderCustomModel> {
    return await this.requestJson<OrganizationProviderCustomModel>(
      "POST",
      `/v1/organizations/${organizationId}/model-providers/openai_compatible/endpoints/${encodeURIComponent(connectionId)}/models`,
      request,
    );
  }

  /** Set an OpenAI-compatible endpoint model's reasoning levels, or read them again from the endpoint. */
  async setOrganizationCompatibleEndpointModelReasoning(
    organizationId: string,
    connectionId: string,
    customModelId: string,
    request: SetOrganizationCompatibleEndpointModelReasoningRequest,
  ): Promise<OrganizationCompatibleEndpointModel> {
    return await this.requestJson<OrganizationCompatibleEndpointModel>(
      "PUT",
      `/v1/organizations/${organizationId}/model-providers/openai_compatible/endpoints/${encodeURIComponent(connectionId)}/models/${encodeURIComponent(customModelId)}/reasoning`,
      request,
    );
  }

  /** Set what an OpenAI-compatible endpoint model's usage costs, or null for unknown. */
  async setOrganizationCompatibleEndpointModelListPrice(
    organizationId: string,
    connectionId: string,
    customModelId: string,
    request: SetOrganizationCustomModelListPriceRequest,
  ): Promise<OrganizationCompatibleEndpointModel> {
    return await this.requestJson<OrganizationCompatibleEndpointModel>(
      "PUT",
      `/v1/organizations/${organizationId}/model-providers/openai_compatible/endpoints/${encodeURIComponent(connectionId)}/models/${encodeURIComponent(customModelId)}/list-price`,
      request,
    );
  }

  /** Remove a model from an OpenAI-compatible endpoint. */
  async deleteOrganizationCompatibleEndpointModel(
    organizationId: string,
    connectionId: string,
    customModelId: string,
    request: DeleteOrganizationProviderCustomModelRequest,
  ): Promise<OrganizationProviderCustomModel> {
    return await this.requestJson<OrganizationProviderCustomModel>(
      "DELETE",
      `/v1/organizations/${organizationId}/model-providers/openai_compatible/endpoints/${encodeURIComponent(connectionId)}/models/${encodeURIComponent(customModelId)}`,
      request,
    );
  }

  /** Organization subscription management requires an administrator browser session. */
  async getModelConnectionAccess(target: {
    scope: "organizations" | "workspaces";
    scopeId: string;
    kind:
      | "codex"
      | "supergrok"
      | "vercel_gateway"
      | "openrouter"
      | "anthropic"
      | "claude_subscription";
    connectionId: string;
  }): Promise<ModelConnectionAccessResponse>;
  async getModelConnectionAccess(target: {
    scope: "organizations" | "workspaces";
    scopeId: string;
    kind: ModelConnectionAccessKind;
    connectionId: string;
  }): Promise<ModelConnectionAccessResponse>;
  async getModelConnectionAccess(target: {
    scope: "organizations" | "workspaces";
    scopeId: string;
    kind: ModelConnectionAccessKind;
    connectionId: string;
  }): Promise<ModelConnectionAccessResponse> {
    return await this.requestJson(
      "GET",
      `/v1/${target.scope}/${encodeURIComponent(target.scopeId)}/model-connections/${target.kind}/${encodeURIComponent(target.connectionId)}/access`,
    );
  }

  async updateModelConnectionAccess(
    target: {
      scope: "organizations" | "workspaces";
      scopeId: string;
      kind:
        | "codex"
        | "supergrok"
        | "vercel_gateway"
        | "openrouter"
        | "anthropic"
        | "claude_subscription";
      connectionId: string;
    },
    policy: ModelConnectionAccessPolicy,
  ): Promise<ModelConnectionAccessPolicy>;
  async updateModelConnectionAccess(
    target: {
      scope: "organizations" | "workspaces";
      scopeId: string;
      kind: ModelConnectionAccessKind;
      connectionId: string;
    },
    policy: ModelConnectionAccessPolicy,
  ): Promise<ModelConnectionAccessPolicy>;
  async updateModelConnectionAccess(
    target: {
      scope: "organizations" | "workspaces";
      scopeId: string;
      kind: ModelConnectionAccessKind;
      connectionId: string;
    },
    policy: ModelConnectionAccessPolicy,
  ): Promise<ModelConnectionAccessPolicy> {
    return await this.requestJson(
      "PUT",
      `/v1/${target.scope}/${encodeURIComponent(target.scopeId)}/model-connections/${target.kind}/${encodeURIComponent(target.connectionId)}/access`,
      policy,
    );
  }

  /**
   * Stops a workspace from using another workspace's own subscription account
   * that was shared with it. Only the owning workspace or the organization
   * changes the account otherwise. Requires workspace admin.
   */
  async removeModelConnectionFromWorkspace(target: {
    workspaceId: string;
    kind: "codex" | "supergrok" | "claude_subscription";
    connectionId: string;
  }): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/workspaces/${encodeURIComponent(target.workspaceId)}/model-connections/${target.kind}/${encodeURIComponent(target.connectionId)}/access`,
    );
  }
}

/** The model catalog and custom models. @internal */
class ModelsApi extends ModelProvidersApi {
  /** Authenticated model definitions plus workspace-specific selectability. */
  async getWorkspaceModelCatalog(
    workspaceId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<WorkspaceModelCatalogResponse> {
    return await this.requestJson<WorkspaceModelCatalogResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/model-catalog`,
      undefined,
      {},
      options,
    );
  }

  /** List workspace-owned unpinned Vercel AI Gateway model slugs. */
  async listWorkspaceGatewayCustomModels(
    workspaceId: string,
  ): Promise<WorkspaceGatewayCustomModelsResponse> {
    return await this.requestJson<WorkspaceGatewayCustomModelsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/gateway-custom-models`,
    );
  }

  /** Add one exact upstream Vercel AI Gateway slug. */
  async createWorkspaceGatewayCustomModel(
    workspaceId: string,
    request: CreateWorkspaceGatewayCustomModelRequest,
  ): Promise<WorkspaceGatewayCustomModel> {
    return await this.requestJson<WorkspaceGatewayCustomModel>(
      "POST",
      `/v1/workspaces/${workspaceId}/gateway-custom-models`,
      request,
    );
  }

  /** Remove one workspace custom Gateway model by its stable row id. */
  async deleteWorkspaceGatewayCustomModel(
    workspaceId: string,
    customModelId: string,
    request: DeleteWorkspaceGatewayCustomModelRequest,
  ): Promise<void> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        customModelId,
      )
    ) {
      throw new TypeError("customModelId must be a UUID");
    }
    await this.requestVoid(
      "DELETE",
      `/v1/workspaces/${workspaceId}/gateway-custom-models/${encodeURIComponent(customModelId)}`,
      request,
    );
  }

  /** List workspace-owned unpinned OpenRouter model slugs. */
  async listWorkspaceOpenRouterCustomModels(
    workspaceId: string,
  ): Promise<WorkspaceOpenRouterCustomModelsResponse> {
    return await this.requestJson<WorkspaceOpenRouterCustomModelsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/openrouter-custom-models`,
    );
  }

  /** Add one exact upstream OpenRouter slug. */
  async createWorkspaceOpenRouterCustomModel(
    workspaceId: string,
    request: CreateWorkspaceOpenRouterCustomModelRequest,
  ): Promise<WorkspaceOpenRouterCustomModel> {
    return await this.requestJson<WorkspaceOpenRouterCustomModel>(
      "POST",
      `/v1/workspaces/${workspaceId}/openrouter-custom-models`,
      request,
    );
  }

  /** Remove one workspace custom OpenRouter model by its stable row id. */
  async deleteWorkspaceOpenRouterCustomModel(
    workspaceId: string,
    customModelId: string,
    request: DeleteWorkspaceOpenRouterCustomModelRequest,
  ): Promise<void> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        customModelId,
      )
    ) {
      throw new TypeError("customModelId must be a UUID");
    }
    await this.requestVoid(
      "DELETE",
      `/v1/workspaces/${workspaceId}/openrouter-custom-models/${encodeURIComponent(customModelId)}`,
      request,
    );
  }

  /** List workspace-owned exact Opper model ids (pools or provider/model routes). */
  async listWorkspaceOpperCustomModels(
    workspaceId: string,
  ): Promise<WorkspaceOpperCustomModelsResponse> {
    return await this.requestJson<WorkspaceOpperCustomModelsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/opper-custom-models`,
    );
  }

  /** Add one exact upstream Opper model id. */
  async createWorkspaceOpperCustomModel(
    workspaceId: string,
    request: CreateWorkspaceOpperCustomModelRequest,
  ): Promise<WorkspaceOpperCustomModel> {
    return await this.requestJson<WorkspaceOpperCustomModel>(
      "POST",
      `/v1/workspaces/${workspaceId}/opper-custom-models`,
      request,
    );
  }

  /** Remove one workspace custom Opper model by its stable row id. */
  async deleteWorkspaceOpperCustomModel(
    workspaceId: string,
    customModelId: string,
    request: DeleteWorkspaceOpperCustomModelRequest,
  ): Promise<void> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        customModelId,
      )
    ) {
      throw new TypeError("customModelId must be a UUID");
    }
    await this.requestVoid(
      "DELETE",
      `/v1/workspaces/${workspaceId}/opper-custom-models/${encodeURIComponent(customModelId)}`,
      request,
    );
  }

  /** List workspace-owned Claude model slugs. */
  async listWorkspaceClaudeCustomModels(
    workspaceId: string,
    providerKind: "anthropic" | "claude_subscription",
  ): Promise<WorkspaceGatewayCustomModelsResponse> {
    return await this.requestJson<WorkspaceGatewayCustomModelsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/model-providers/${providerKind}/custom-models`,
    );
  }

  /** Add an immutable workspace-owned Claude model generation. */
  async createWorkspaceClaudeCustomModel(
    workspaceId: string,
    providerKind: "anthropic" | "claude_subscription",
    request: CreateWorkspaceGatewayCustomModelRequest,
  ): Promise<WorkspaceGatewayCustomModel> {
    return await this.requestJson<WorkspaceGatewayCustomModel>(
      "POST",
      `/v1/workspaces/${workspaceId}/model-providers/${providerKind}/custom-models`,
      request,
    );
  }

  /** Retire a workspace-owned Claude model generation. */
  async deleteWorkspaceClaudeCustomModel(
    workspaceId: string,
    providerKind: "anthropic" | "claude_subscription",
    customModelId: string,
    request: DeleteWorkspaceGatewayCustomModelRequest,
  ): Promise<void> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        customModelId,
      )
    )
      throw new TypeError("customModelId must be a UUID");
    await this.requestVoid(
      "DELETE",
      `/v1/workspaces/${workspaceId}/model-providers/${providerKind}/custom-models/${encodeURIComponent(customModelId)}`,
      request,
    );
  }

  /**
   * Set what a workspace's own OpenAI, Azure OpenAI or OpenAI-compatible
   * model key's model costs: the catalogue model it is priced like (an Azure
   * deployment's base model), an explicit rate, or null for unknown.
   */
  async setWorkspaceModelKeyListPrice(
    workspaceId: string,
    connectionId: string,
    request: SetWorkspaceModelKeyListPriceRequest,
  ): Promise<ConnectionMetadata> {
    const response = await this.requestJson<ConnectionResponse>(
      "PUT",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}/list-price`,
      request,
    );
    return response.connection;
  }

  /** Catalogue models with a known list rate that a workspace model key can be priced like. */
  async listModelPriceBasisModels(workspaceId: string): Promise<ModelPriceBasisModelsResponse> {
    return await this.requestJson<ModelPriceBasisModelsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/model-price-basis-models`,
    );
  }
}

/** Sign-in, push notifications and calls for the native apps, and Office workbooks. @internal */
class NativeAppsApi extends ModelsApi {
  /**
   * Approve a native app sign-in from the signed-in browser. Returns the app's
   * callback (`<scheme>://auth/callback?code=…&state=…`) to navigate to.
   */
  async authorizeNativeApp(input: NativeAppAuthorizeInput): Promise<{ redirectUrl: string }> {
    return await this.requestJson<{ redirectUrl: string }>(
      "POST",
      "/v1/native-app/authorize",
      input,
    );
  }

  /** Start a sign-in the person approves in their browser (see `NativeAppRelayInput`). */
  async createNativeAppRelay(input: NativeAppRelayInput): Promise<NativeAppRelay> {
    return await this.requestJson<NativeAppRelay>("POST", "/v1/native-app/relays", input);
  }

  /** Approve an app's relayed sign-in from the signed-in browser with the code the app shows. */
  async approveNativeAppRelay(input: { relayId: string; confirmationCode: string }): Promise<void> {
    await this.requestJson<unknown>("POST", "/v1/native-app/relays/approve", input);
  }

  /** Check a relayed sign-in with the app's PKCE verifier. */
  async pollNativeAppRelay(input: {
    relayId: string;
    codeVerifier: string;
  }): Promise<NativeAppRelayPoll> {
    return await this.requestJson<NativeAppRelayPoll>("POST", "/v1/native-app/relays/poll", input);
  }

  /** Exchange a native app sign-in code and its PKCE verifier for the app's credential. */
  async exchangeNativeAppCode(input: NativeAppTokenInput): Promise<NativeAppToken> {
    return await this.requestJson<NativeAppToken>("POST", "/v1/native-app/token", input);
  }

  /**
   * A ticket an Office add-in uses to connect the open workbook to this
   * workspace for the signed-in person (see `@opengeni/sdk/office`).
   */
  async createOfficeWorkbookTicket(workspaceId: string): Promise<OfficeWorkbookTicket> {
    return await this.requestJson<OfficeWorkbookTicket>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/office/workbook-tickets`,
      {},
    );
  }

  /** The caller's open workbooks in this workspace, newest first. */
  async listOfficeWorkbooks(workspaceId: string): Promise<OfficeWorkbook[]> {
    const { workbooks } = await this.requestJson<{
      workbooks: OfficeWorkbook[];
    }>("GET", `/v1/workspaces/${encodeURIComponent(workspaceId)}/office/workbooks`);
    return workbooks;
  }

  /** Revoke the native app credential this client signs in with. */
  async signOutNativeApp(): Promise<void> {
    await this.requestJson<unknown>("POST", "/v1/native-app/sign-out", {});
  }

  /** This app credential's push registration, or null when it gets no pushes. */
  async getNativePushDevice(): Promise<NativePushDevice | null> {
    const { device } = await this.requestJson<{
      device: NativePushDevice | null;
    }>("GET", "/v1/native-app/push-device");
    return device;
  }

  /** Register (or update) this device's push token and rules for this app credential. */
  async registerNativePushDevice(input: RegisterNativePushDeviceInput): Promise<NativePushDevice> {
    const { device } = await this.requestJson<{ device: NativePushDevice }>(
      "PUT",
      "/v1/native-app/push-device",
      input,
    );
    return device;
  }

  /** Stop pushes to this device for this app credential. */
  async unregisterNativePushDevice(): Promise<void> {
    await this.requestJson<unknown>("DELETE", "/v1/native-app/push-device");
  }

  /** An agent's call to the signed-in person, while it rings and after. */
  async getAgentCall(workspaceId: string, callId: string): Promise<AgentCall> {
    const { call } = await this.requestJson<{ call: AgentCall }>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agent-calls/${encodeURIComponent(callId)}`,
    );
    return call;
  }

  /**
   * Take an agent's call. The first phone to answer wins; the call comes back
   * `answered` with `answeredHere: true`, then start the chat's voice call.
   * A call already taken, declined or rung out comes back in that state.
   */
  async answerAgentCall(
    workspaceId: string,
    callId: string,
    options: { device?: string } = {},
  ): Promise<AgentCall> {
    const { call } = await this.requestJson<{ call: AgentCall }>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agent-calls/${encodeURIComponent(callId)}/answer`,
      options,
    );
    return call;
  }

  /** Decline an agent's call: it stops ringing everywhere and the agent is told. */
  async declineAgentCall(workspaceId: string, callId: string): Promise<AgentCall> {
    const { call } = await this.requestJson<{ call: AgentCall }>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agent-calls/${encodeURIComponent(callId)}/decline`,
      {},
    );
    return call;
  }

  /**
   * The phones your product rings for this person's agent calls, as they last
   * stated through it; null when none. For products that ring their own app
   * from the `session.agentCall.ringing` webhook.
   */
  async getAgentCallHostPhones(workspaceId: string): Promise<AgentCallHostPhones | null> {
    const { hostPhones } = await this.requestJson<{ hostPhones: AgentCallHostPhones | null }>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agent-call-phones`,
    );
    return hostPhones;
  }

  /**
   * State how many of this person's phones your product rings for agent calls
   * (the phones where they turned agent calls on in your app), so agents can
   * call them; `phones: 0` removes them. `teammates` lets agents working for
   * other members of a shared workspace ring them too. Applies across the
   * person's workspaces in this organization.
   */
  async setAgentCallHostPhones(
    workspaceId: string,
    input: { phones: number; teammates?: boolean },
  ): Promise<AgentCallHostPhones | null> {
    const { hostPhones } = await this.requestJson<{ hostPhones: AgentCallHostPhones | null }>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/agent-call-phones`,
      input,
    );
    return hostPhones;
  }
}

/** Organization connectors, trusted token issuers and organization MCP connections. @internal */
class OrganizationConnectorsApi extends NativeAppsApi {
  /** The organization's connectors and where each works (organization owners and admins). */
  async listOrganizationConnectors(organizationId: string): Promise<OrganizationConnector[]> {
    const response = await this.requestJson<ListOrganizationConnectorsResponse>(
      "GET",
      `/v1/organizations/${organizationId}/connectors`,
    );
    return response.connectors;
  }

  /**
   * Preview an API integration (a reviewed definition, or a custom OpenAPI or
   * GraphQL API) for the organization before adding it: its tools, how it
   * signs in, and the revision `createOrganizationConnector` must match.
   */
  async previewOrganizationApiIntegration(
    organizationId: string,
    request: PreviewOrganizationApiIntegrationRequest,
  ): Promise<ApiIntegrationPreview> {
    return await this.requestJson<ApiIntegrationPreview>(
      "POST",
      `/v1/organizations/${organizationId}/connectors/api-integrations/preview`,
      request,
    );
  }

  /**
   * Add a catalog connector, a custom MCP server or a previewed API
   * integration for the workspaces its availability selects.
   */
  async createOrganizationConnector(
    organizationId: string,
    request: CreateOrganizationConnectorRequest,
  ): Promise<OrganizationConnector> {
    return await this.requestJson<OrganizationConnector>(
      "POST",
      `/v1/organizations/${organizationId}/connectors`,
      request,
    );
  }

  /** Change where it works, its tools, whether it is on, or its organization key. */
  async updateOrganizationConnector(
    organizationId: string,
    connectorId: string,
    request: UpdateOrganizationConnectorRequest,
  ): Promise<OrganizationConnector> {
    return await this.requestJson<OrganizationConnector>(
      "PATCH",
      `/v1/organizations/${organizationId}/connectors/${connectorId}`,
      request,
    );
  }

  /** Remove it; every workspace stops serving it at once. */
  async deleteOrganizationConnector(organizationId: string, connectorId: string): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/organizations/${organizationId}/connectors/${connectorId}`,
    );
  }

  /**
   * Whether a connector can connect everyone automatically: its server must
   * accept ID-JAGs (MCP Enterprise-Managed Authorization). Ask before adding it.
   */
  async checkOrganizationConnectorAutoConnect(
    organizationId: string,
    request: CheckOrganizationConnectorAutoConnectRequest,
  ): Promise<AutoConnectSupport> {
    return await this.requestJson<AutoConnectSupport>(
      "POST",
      `/v1/organizations/${organizationId}/connectors/auto-connect/check`,
      request,
    );
  }

  /**
   * Try an auto-connect connector as yourself: Opengeni signs an ID-JAG for
   * you and the app redeems it. Saves only the outcome on the connector.
   */
  async testOrganizationConnectorAutoConnect(
    organizationId: string,
    connectorId: string,
  ): Promise<TestOrganizationConnectorAutoConnectResponse> {
    return await this.requestJson<TestOrganizationConnectorAutoConnectResponse>(
      "POST",
      `/v1/organizations/${organizationId}/connectors/${connectorId}/auto-connect/test`,
      {},
    );
  }

  /**
   * Connect yourself to an auto-connect connector that works in this
   * workspace. When the app refuses, the message says why; sign in instead.
   */
  async connectWorkspaceOrganizationConnector(
    workspaceId: string,
    connectorId: string,
  ): Promise<{ status: "connected" } | { status: "refused"; message: string }> {
    return await this.requestJson<{ status: "connected" } | { status: "refused"; message: string }>(
      "POST",
      `/v1/workspaces/${workspaceId}/organization-connectors/${connectorId}/connect`,
      {},
    );
  }

  /**
   * Issuers whose ID-JAGs connect members to the organization MCP server
   * with no sign-in (Claude's organization issuer, or an identity provider),
   * with the MCP URL and audience to give the app. Owners and admins.
   */
  async listMcpTrustedIssuers(organizationId: string): Promise<ListMcpTrustedIssuersResponse> {
    return await this.requestJson<ListMcpTrustedIssuersResponse>(
      "GET",
      `/v1/organizations/${organizationId}/mcp-trusted-issuers`,
    );
  }

  /** Look an issuer up before trusting it: whether its signing keys load. */
  async checkMcpTrustedIssuer(
    organizationId: string,
    request: CheckMcpTrustedIssuerRequest,
  ): Promise<CheckMcpTrustedIssuerResponse> {
    return await this.requestJson<CheckMcpTrustedIssuerResponse>(
      "POST",
      `/v1/organizations/${organizationId}/mcp-trusted-issuers/check`,
      request,
    );
  }

  /** Trust an issuer, with the access every app it connects gets. */
  async createMcpTrustedIssuer(
    organizationId: string,
    request: CreateMcpTrustedIssuerRequest,
  ): Promise<McpTrustedIssuer> {
    return await this.requestJson<McpTrustedIssuer>(
      "POST",
      `/v1/organizations/${organizationId}/mcp-trusted-issuers`,
      request,
    );
  }

  /**
   * Change a trusted issuer. New access applies to every app it connected;
   * turning it off disconnects them.
   */
  async updateMcpTrustedIssuer(
    organizationId: string,
    trustedIssuerId: string,
    request: UpdateMcpTrustedIssuerRequest,
  ): Promise<McpTrustedIssuer> {
    return await this.requestJson<McpTrustedIssuer>(
      "PATCH",
      `/v1/organizations/${organizationId}/mcp-trusted-issuers/${trustedIssuerId}`,
      request,
    );
  }

  /** Stop trusting an issuer and disconnect every app it connected. */
  async deleteMcpTrustedIssuer(organizationId: string, trustedIssuerId: string): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/organizations/${organizationId}/mcp-trusted-issuers/${trustedIssuerId}`,
    );
  }

  /** Recent auto-connect attempts through an issuer, refusals with their reason. */
  async listMcpTrustedIssuerEvents(
    organizationId: string,
    trustedIssuerId: string,
  ): Promise<ListMcpTrustedIssuerEventsResponse> {
    return await this.requestJson<ListMcpTrustedIssuerEventsResponse>(
      "GET",
      `/v1/organizations/${organizationId}/mcp-trusted-issuers/${trustedIssuerId}/events`,
    );
  }

  /**
   * Agents people connected to the organization MCP server (`/v1/mcp`).
   * Everyone sees their own; owners and admins see everyone's. Browser only:
   * keys and agents are refused, so an agent can't widen its own access.
   */
  async listOrganizationMcpConnections(
    organizationId: string,
  ): Promise<OrganizationMcpConnectionList> {
    return await this.requestJson<OrganizationMcpConnectionList>(
      "GET",
      `/v1/organizations/${organizationId}/mcp-connections`,
    );
  }

  /** Change what a connected agent can do and where; its next request uses it. Only its person. */
  async updateOrganizationMcpConnection(
    organizationId: string,
    connectionId: string,
    request: UpdateOrganizationMcpConnectionRequest,
  ): Promise<OrganizationMcpConnection> {
    return await this.requestJson<OrganizationMcpConnection>(
      "PATCH",
      `/v1/organizations/${organizationId}/mcp-connections/${connectionId}`,
      request,
    );
  }

  /** Disconnect an agent: every token it holds is refused from now on. */
  async deleteOrganizationMcpConnection(
    organizationId: string,
    connectionId: string,
  ): Promise<void> {
    // JSON even without fields: the route admits browsers only as same-origin JSON.
    await this.requestVoid(
      "DELETE",
      `/v1/organizations/${organizationId}/mcp-connections/${connectionId}`,
      {},
    );
  }
}

/** Organization members, workspaces, policies and recovery. @internal */
class OrganizationsApi extends OrganizationConnectorsApi {
  /** Whether owners and admins may give agent sessions admin access (owners and admins). */
  async getOrganizationAgentAdminAccess(
    organizationId: string,
  ): Promise<OrganizationAgentAdminAccess> {
    return await this.requestJson<OrganizationAgentAdminAccess>(
      "GET",
      `/v1/organizations/${organizationId}/agent-admin-access`,
    );
  }

  /**
   * Allow or stop admin access for agent sessions. Turning it off ends every
   * session's admin access. An owner or admin, in the app.
   */
  async updateOrganizationAgentAdminAccess(
    organizationId: string,
    request: UpdateOrganizationAgentAdminAccessRequest,
  ): Promise<OrganizationAgentAdminAccess> {
    return await this.requestJson<OrganizationAgentAdminAccess>(
      "PATCH",
      `/v1/organizations/${organizationId}/agent-admin-access`,
      request,
    );
  }

  /**
   * The organization's privacy choices: who sees new chats and schedules by
   * default, and whether admins see that other people's Only me schedules
   * exist. `limits` reports what this deployment fixes. An owner or admin.
   */
  async getOrganizationPrivacySettings(
    organizationId: string,
  ): Promise<OrganizationPrivacySettings> {
    return await this.requestJson<OrganizationPrivacySettings>(
      "GET",
      `/v1/organizations/${organizationId}/privacy-settings`,
    );
  }

  /** Change the organization's privacy choices, within the deployment's limits. */
  async updateOrganizationPrivacySettings(
    organizationId: string,
    request: UpdateOrganizationPrivacySettingsRequest,
  ): Promise<OrganizationPrivacySettings> {
    return await this.requestJson<OrganizationPrivacySettings>(
      "PATCH",
      `/v1/organizations/${organizationId}/privacy-settings`,
      request,
    );
  }

  /** The organization's EU-only inference setting. Any member. */
  async getOrganizationInferenceResidency(
    organizationId: string,
  ): Promise<OrganizationInferenceResidency> {
    return await this.requestJson<OrganizationInferenceResidency>(
      "GET",
      `/v1/organizations/${organizationId}/inference-residency`,
    );
  }

  /**
   * Turn EU-only inference on (an owner or admin) or off (an owner or admin in
   * the app in a browser, never an agent or API key).
   */
  async updateOrganizationInferenceResidency(
    organizationId: string,
    request: UpdateOrganizationInferenceResidencyRequest,
  ): Promise<OrganizationInferenceResidency> {
    return await this.requestJson<OrganizationInferenceResidency>(
      "PATCH",
      `/v1/organizations/${organizationId}/inference-residency`,
      request,
    );
  }

  /** Create a new organization owned by the current managed human. */
  async createOrganization(
    request: CreateOrganizationRequest,
  ): Promise<CreateOrganizationResponse> {
    return await this.requestJson<CreateOrganizationResponse>("POST", "/v1/organizations", request);
  }

  /** Create another organization owned by the current managed human. */
  async createAdditionalOrganization(
    request: CreateAdditionalOrganizationRequest,
  ): Promise<CreateAdditionalOrganizationResponse> {
    return await this.requestJson<CreateAdditionalOrganizationResponse>(
      "POST",
      "/v1/organizations/additional",
      request,
    );
  }

  /** Pending and historical invitations addressed to the current managed human. */
  async listOrganizationInvitations(
    options: { cursor?: string; limit?: number } = {},
  ): Promise<ListOrganizationInvitationsPageResponse> {
    const query = new URLSearchParams();
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return await this.requestJson<ListOrganizationInvitationsPageResponse>(
      "GET",
      `/v1/organization-invitations${suffix}`,
    );
  }

  /** Admin-only deterministic page of invitations for one organization. */
  async listOrganizationInvitationsForOrganization(
    organizationId: string,
    options: { cursor?: string; limit?: number } = {},
  ): Promise<ListOrganizationInvitationsPageResponse> {
    const query = new URLSearchParams();
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return await this.requestJson<ListOrganizationInvitationsPageResponse>(
      "GET",
      `/v1/organizations/${organizationId}/invitations${suffix}`,
    );
  }

  async createOrganizationInvitation(
    organizationId: string,
    request: CreateOrganizationInvitationRequest,
  ): Promise<OrganizationInvitation> {
    return await this.requestJson<OrganizationInvitation>(
      "POST",
      `/v1/organizations/${organizationId}/invitations`,
      request,
    );
  }

  async acceptOrganizationInvitation(
    invitationId: string,
    request: AcceptOrganizationInvitationRequest,
  ): Promise<AcceptOrganizationInvitationResponse> {
    return await this.requestJson<AcceptOrganizationInvitationResponse>(
      "POST",
      `/v1/organization-invitations/${invitationId}/accept`,
      request,
    );
  }

  async revokeOrganizationInvitation(
    organizationId: string,
    invitationId: string,
    request: RevokeOrganizationInvitationRequest,
  ): Promise<OrganizationInvitation> {
    return await this.requestJson<OrganizationInvitation>(
      "POST",
      `/v1/organizations/${organizationId}/invitations/${invitationId}/revoke`,
      request,
    );
  }

  async listOrganizationAdministrationMembers(
    organizationId: string,
  ): Promise<ListOrganizationAdministrationMembersResponse> {
    return await this.requestJson<ListOrganizationAdministrationMembersResponse>(
      "GET",
      `/v1/organizations/${organizationId}/members`,
    );
  }

  /** @deprecated Use listOrganizationAdministrationMembers for its privacy-safe projection. */
  async listOrganizationMembers(
    organizationId: string,
  ): Promise<ListOrganizationAdministrationMembersResponse> {
    return await this.listOrganizationAdministrationMembers(organizationId);
  }

  /**
   * The end users an embedding product manages through the API (`asUser`),
   * which the member list leaves out: one page by source and then name.
   * Owners and admins only.
   */
  async listOrganizationProductUsers(
    organizationId: string,
    query: { q?: string; cursor?: string; limit?: number } = {},
  ): Promise<ListOrganizationProductUsersResponse> {
    const params = new URLSearchParams();
    if (query.q?.trim()) params.set("q", query.q.trim());
    if (query.cursor) params.set("cursor", query.cursor);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const search = params.toString();
    return await this.requestJson<ListOrganizationProductUsersResponse>(
      "GET",
      `/v1/organizations/${organizationId}/product-users${search ? `?${search}` : ""}`,
    );
  }

  /** Who is in the organization, by name only; any member may read it. */
  async listOrganizationMemberNames(
    organizationId: string,
  ): Promise<ListOrganizationMemberNamesResponse> {
    return await this.requestJson<ListOrganizationMemberNamesResponse>(
      "GET",
      `/v1/organizations/${organizationId}/member-names`,
    );
  }

  /**
   * Canonical organization identity, the role catalog, the number of shared
   * (non-personal) workspaces, and one page of them in name order with one
   * page of each access roster. Pass `nextCursor` back as `cursor` (with the
   * same `query`) for the next page; `limit: 0` reads only the summary.
   */
  async getOrganizationAdministrationOverview(
    organizationId: string,
    options: OrganizationAdministrationOverviewQuery = {},
  ): Promise<OrganizationAdministrationOverview> {
    const query = new URLSearchParams();
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.query) query.set("query", options.query);
    if (options.memberLimit !== undefined) query.set("memberLimit", String(options.memberLimit));
    if (options.organizationMembershipId) {
      query.set("organizationMembershipId", options.organizationMembershipId);
    }
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return await this.requestJson<OrganizationAdministrationOverview>(
      "GET",
      `/v1/organizations/${organizationId}/overview${suffix}`,
    );
  }

  /**
   * One shared workspace with one page of its access roster. Pass
   * `membersNextCursor` back as `memberCursor` for the roster's next page.
   */
  async getOrganizationWorkspace(
    organizationId: string,
    workspaceId: string,
    options: OrganizationWorkspaceAccessQuery = {},
  ): Promise<OrganizationWorkspaceAccess> {
    const query = new URLSearchParams();
    if (options.memberCursor) query.set("memberCursor", options.memberCursor);
    if (options.memberLimit !== undefined) query.set("memberLimit", String(options.memberLimit));
    if (options.organizationMembershipId) {
      query.set("organizationMembershipId", options.organizationMembershipId);
    }
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return await this.requestJson<OrganizationWorkspaceAccess>(
      "GET",
      `/v1/organizations/${organizationId}/workspaces/${workspaceId}${suffix}`,
    );
  }

  /** Create a shared workspace and grant its creator explicit workspace-admin access. */
  async createOrganizationWorkspace(
    organizationId: string,
    request: CreateOrganizationWorkspaceRequest,
  ): Promise<OrganizationWorkspaceAccess> {
    return await this.requestJson<OrganizationWorkspaceAccess>(
      "POST",
      `/v1/organizations/${organizationId}/workspaces`,
      request,
    );
  }

  /** Rename one shared workspace under an exact optimistic-concurrency fence. */
  async updateOrganizationWorkspace(
    organizationId: string,
    workspaceId: string,
    request: UpdateOrganizationWorkspaceRequest,
  ): Promise<OrganizationWorkspaceAccess> {
    return await this.requestJson<OrganizationWorkspaceAccess>(
      "PATCH",
      `/v1/organizations/${organizationId}/workspaces/${workspaceId}`,
      request,
    );
  }

  async updateOrganizationWorkspaceSettings(
    organizationId: string,
    workspaceId: string,
    request: UpdateWorkspaceSettingsRequest,
  ): Promise<Workspace> {
    return await this.requestJson<Workspace>(
      "PATCH",
      `/v1/organizations/${organizationId}/workspaces/${workspaceId}/settings`,
      request,
    );
  }

  /**
   * Delete an organization (shared) workspace. Accepts an organization owner
   * session or an organization API key with `workspace:admin` (for tenant
   * offboarding); never deletes a Personal workspace. 409 until quiescent.
   */
  async deleteOrganizationWorkspace(organizationId: string, workspaceId: string): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/organizations/${organizationId}/workspaces/${workspaceId}`,
    );
  }

  async putOrganizationWorkspaceMember(
    organizationId: string,
    workspaceId: string,
    membershipId: string,
    request: PutOrganizationWorkspaceMemberRequest,
  ): Promise<OrganizationWorkspaceAccessMember> {
    return await this.requestJson<OrganizationWorkspaceAccessMember>(
      "PUT",
      `/v1/organizations/${organizationId}/workspaces/${workspaceId}/members/${membershipId}`,
      request,
    );
  }

  async revokeOrganizationWorkspaceMember(
    organizationId: string,
    workspaceId: string,
    membershipId: string,
    request: RevokeOrganizationWorkspaceMemberRequest,
  ): Promise<RevokeOrganizationWorkspaceMemberResponse> {
    return await this.requestJson<RevokeOrganizationWorkspaceMemberResponse>(
      "POST",
      `/v1/organizations/${organizationId}/workspaces/${workspaceId}/members/${membershipId}/revoke`,
      request,
    );
  }

  /** Rename the organization under an exact optimistic-concurrency fence. */
  async updateOrganizationName(
    organizationId: string,
    request: UpdateOrganizationNameRequest,
  ): Promise<OrganizationSummary> {
    return await this.requestJson<OrganizationSummary>(
      "PATCH",
      `/v1/organizations/${organizationId}`,
      request,
    );
  }

  async updateOrganizationMember(
    organizationId: string,
    membershipId: string,
    request: UpdateOrganizationMemberRequest,
  ): Promise<OrganizationMember> {
    return await this.requestJson<OrganizationMember>(
      "PATCH",
      `/v1/organizations/${organizationId}/members/${membershipId}`,
      request,
    );
  }

  async getOrganizationRetentionPolicy(
    organizationId: string,
  ): Promise<OrganizationRetentionPolicy> {
    return await this.requestJson<OrganizationRetentionPolicy>(
      "GET",
      `/v1/organizations/${organizationId}/retention-policy`,
    );
  }

  async updateOrganizationRetentionPolicy(
    organizationId: string,
    request: UpdateOrganizationRetentionPolicyRequest,
  ): Promise<OrganizationRetentionPolicy> {
    return await this.requestJson<OrganizationRetentionPolicy>(
      "PATCH",
      `/v1/organizations/${organizationId}/retention-policy`,
      request,
    );
  }

  async getOrganizationRecovery(organizationId: string): Promise<OrganizationRecoveryOverview> {
    return await this.requestJson<OrganizationRecoveryOverview>(
      "GET",
      `/v1/organizations/${organizationId}/recovery`,
    );
  }

  async configureOrganizationRecoveryPolicy(
    organizationId: string,
    request: ConfigureOrganizationRecoveryPolicyRequest,
  ): Promise<OrganizationRecoveryMutationResponse> {
    return await this.requestJson<OrganizationRecoveryMutationResponse>(
      "PUT",
      `/v1/organizations/${organizationId}/recovery/policy`,
      request,
    );
  }

  async acceptOrganizationRecoveryCustody(
    organizationId: string,
    request: AcceptOrganizationRecoveryCustodyRequest,
  ): Promise<OrganizationRecoveryMutationResponse> {
    return await this.requestJson<OrganizationRecoveryMutationResponse>(
      "POST",
      `/v1/organizations/${organizationId}/recovery/policy/accept`,
      request,
    );
  }

  async disableOrganizationRecoveryPolicy(
    organizationId: string,
    request: DisableOrganizationRecoveryPolicyRequest,
  ): Promise<OrganizationRecoveryMutationResponse> {
    return await this.requestJson<OrganizationRecoveryMutationResponse>(
      "POST",
      `/v1/organizations/${organizationId}/recovery/policy/disable`,
      request,
    );
  }

  async startOrganizationRecoveryOperation(
    organizationId: string,
    request: StartOrganizationRecoveryOperationRequest,
  ): Promise<OrganizationRecoveryMutationResponse> {
    return await this.requestJson<OrganizationRecoveryMutationResponse>(
      "POST",
      `/v1/organizations/${organizationId}/recovery/operations`,
      request,
    );
  }

  async approveOrganizationRecoveryOperation(
    organizationId: string,
    recoveryOperationId: string,
    request: OrganizationRecoveryOperationCommandRequest,
  ): Promise<OrganizationRecoveryMutationResponse> {
    return await this.requestJson<OrganizationRecoveryMutationResponse>(
      "POST",
      `/v1/organizations/${organizationId}/recovery/operations/${recoveryOperationId}/approve`,
      request,
    );
  }

  async cancelOrganizationRecoveryOperation(
    organizationId: string,
    recoveryOperationId: string,
    request: OrganizationRecoveryOperationCommandRequest,
  ): Promise<OrganizationRecoveryMutationResponse> {
    return await this.requestJson<OrganizationRecoveryMutationResponse>(
      "POST",
      `/v1/organizations/${organizationId}/recovery/operations/${recoveryOperationId}/cancel`,
      request,
    );
  }

  async executeOrganizationRecoveryOperation(
    organizationId: string,
    recoveryOperationId: string,
    request: OrganizationRecoveryOperationCommandRequest,
  ): Promise<OrganizationRecoveryMutationResponse> {
    return await this.requestJson<OrganizationRecoveryMutationResponse>(
      "POST",
      `/v1/organizations/${organizationId}/recovery/operations/${recoveryOperationId}/execute`,
      request,
    );
  }
}

/** Plugin preview, installation and removal. @internal */
class PluginsApi extends OrganizationsApi {
  async previewPlugin(workspaceId: string, request: PreviewPluginRequest): Promise<PluginPreview> {
    return await this.requestJson<PluginPreview>(
      "POST",
      `/v1/workspaces/${workspaceId}/plugins/preview`,
      request,
    );
  }

  async getInstalledPluginDetails(
    workspaceId: string,
    pluginKey: string,
  ): Promise<import("@opengeni/contracts").PluginDiscoveryItem> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/plugins/details`, undefined, {
      pluginKey,
    });
  }

  async listInstalledPlugins(workspaceId: string): Promise<ListInstalledPluginsResponse> {
    return await this.requestJson<ListInstalledPluginsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/plugins`,
    );
  }

  async installPlugin(
    workspaceId: string,
    request: InstallPluginRequest,
  ): Promise<InstalledPlugin> {
    return await this.requestJson<InstalledPlugin>(
      "POST",
      `/v1/workspaces/${workspaceId}/plugins/install`,
      request,
    );
  }

  async previewPluginUninstall(
    workspaceId: string,
    pluginKey: string,
  ): Promise<PluginUninstallPreview> {
    return await this.requestJson<PluginUninstallPreview>(
      "GET",
      `/v1/workspaces/${workspaceId}/plugins/${encodeURIComponent(pluginKey)}/uninstall-preview`,
    );
  }

  async uninstallPlugin(
    workspaceId: string,
    pluginKey: string,
    request: UninstallPluginRequest,
  ): Promise<UninstallPluginResult> {
    return await this.requestJson<UninstallPluginResult>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/plugins/${encodeURIComponent(pluginKey)}`,
      request,
    );
  }
}

/** The registry of learned preferences. @internal */
class PreferenceRegistryApi extends PluginsApi {
  async listPreferenceRegistry(
    workspaceId: string,
    options: PreferenceRegistryListOptions = {},
  ): Promise<PreferenceRegistryListResponse> {
    const params = new URLSearchParams();
    if (options.scope) params.set("scope", options.scope);
    if (options.status) params.set("status", options.status);
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    const query = params.toString();
    return await this.requestJson<PreferenceRegistryListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/preferences${query ? `?${query}` : ""}`,
    );
  }

  async getPreferenceRegistry(
    workspaceId: string,
    preferenceId: string,
  ): Promise<PreferenceRegistryDetailResponse> {
    return await this.requestJson<PreferenceRegistryDetailResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/preferences/${encodeURIComponent(preferenceId)}`,
    );
  }

  async createPreferenceRegistryProposal(
    workspaceId: string,
    request: CreatePreferenceRegistryProposalRequest,
  ): Promise<PreferenceRegistryRecord> {
    return await this.requestJson<PreferenceRegistryRecord>(
      "POST",
      `/v1/workspaces/${workspaceId}/preferences/proposals`,
      request,
    );
  }

  async activatePreferenceRegistryRevision(
    workspaceId: string,
    preferenceId: string,
    request: ActivatePreferenceRegistryRevisionRequest,
  ): Promise<PreferenceRegistryMutationResponse> {
    return await this.requestJson<PreferenceRegistryMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/preferences/${encodeURIComponent(preferenceId)}/activate`,
      request,
    );
  }

  async correctPreferenceRegistry(
    workspaceId: string,
    preferenceId: string,
    request: CorrectPreferenceRegistryRequest,
  ): Promise<PreferenceRegistryMutationResponse> {
    return await this.requestJson<PreferenceRegistryMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/preferences/${encodeURIComponent(preferenceId)}/correct`,
      request,
    );
  }

  async changePreferenceRegistryScope(
    workspaceId: string,
    preferenceId: string,
    request: ChangePreferenceRegistryScopeRequest,
  ): Promise<PreferenceRegistryMutationResponse> {
    return await this.requestJson<PreferenceRegistryMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/preferences/${encodeURIComponent(preferenceId)}/scope`,
      request,
    );
  }

  async deactivatePreferenceRegistry(
    workspaceId: string,
    preferenceId: string,
    request: DeactivatePreferenceRegistryRequest,
  ): Promise<PreferenceRegistryMutationResponse> {
    return await this.requestJson<PreferenceRegistryMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/preferences/${encodeURIComponent(preferenceId)}/deactivate`,
      request,
    );
  }

  async supersedePreferenceRegistry(
    workspaceId: string,
    preferenceId: string,
    request: SupersedePreferenceRegistryRequest,
  ): Promise<PreferenceRegistryMutationResponse> {
    return await this.requestJson<PreferenceRegistryMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/preferences/${encodeURIComponent(preferenceId)}/supersede`,
      request,
    );
  }

  async rejectPreferenceRegistryProposal(
    workspaceId: string,
    preferenceId: string,
    request: RejectPreferenceRegistryProposalRequest,
  ): Promise<PreferenceRegistryMutationResponse> {
    return await this.requestJson<PreferenceRegistryMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/preferences/${encodeURIComponent(preferenceId)}/reject`,
      request,
    );
  }

  async getPreferenceRegistrySummary(workspaceId: string): Promise<PreferenceRegistrySnapshot> {
    return await this.requestJson<PreferenceRegistrySnapshot>(
      "GET",
      `/v1/workspaces/${workspaceId}/preferences/summary`,
    );
  }

  async getPreferenceRegistryFullContent(
    workspaceId: string,
    retrievalHandle: string,
  ): Promise<PreferenceRegistryFullContent> {
    return await this.requestJson<PreferenceRegistryFullContent>(
      "POST",
      `/v1/workspaces/${workspaceId}/preferences/full-content`,
      { retrievalHandle },
    );
  }
}

/** Voice sessions, their connections and transcription. @internal */
class RealtimeApi extends PreferenceRegistryApi {
  /** Make one finalization attempt for a recording; callers may retry retained audio. */
  async transcribeAudio(
    workspaceId: string,
    input: TranscribeAudioInput,
  ): Promise<TranscribeAudioResponse> {
    const correlationId = crypto.randomUUID();
    const form = new FormData();
    const filename = filenameForAudioMimeType(input.mimeType);
    const audio =
      input.audio instanceof File
        ? input.audio
        : input.audio instanceof Uint8Array
          ? new File([Uint8Array.from(input.audio)], filename, {
              type: input.mimeType,
            })
          : new File([input.audio], filename, {
              type: input.mimeType || input.audio.type,
            });
    form.append("audio", audio, filename);
    form.append("mimeType", input.mimeType);
    if (input.durationSeconds !== undefined) {
      form.append("durationSeconds", String(input.durationSeconds));
    }
    if (input.language) form.append("language", input.language);
    let response: FetchResponse;
    try {
      response = await this.fetchImpl(this.url(`/v1/workspaces/${workspaceId}/transcriptions`), {
        method: "POST",
        headers: {
          ...this.headers(correlationId),
          Accept: "application/json",
        },
        body: form,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      if (input.signal?.aborted) throw error;
      throw mutationTransportError(correlationId);
    }
    assertApiContractResponse(response, this.apiContractStrict);
    if (!response.ok)
      throw await apiErrorFromResponse(response, {
        method: "POST",
        correlationId,
      });
    await assertJsonResponse(response, { method: "POST", correlationId });
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new OpenGeniApiError(response.status, "Invalid transcription response.", {
        code: "invalid_response",
        mutation: true,
        correlationId,
      });
    }
    if (!isTranscribeAudioResponse(body)) {
      throw new OpenGeniApiError(response.status, "Invalid transcription response.", {
        code: "invalid_response",
        mutation: true,
        correlationId,
      });
    }
    return body;
  }

  /** Negotiate one server-mediated connected-Codex GPT-Live V3 WebRTC call. */
  async negotiateCodexRealtimeWebrtc(
    workspaceId: string,
    sessionId: string,
    request: CodexRealtimeWebrtcRequest,
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<CodexRealtimeWebrtcResponse> {
    return await this.requestJson<CodexRealtimeWebrtcResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime/webrtc`,
      request,
      {},
      { signal: options.signal },
    );
  }

  /**
   * Prepare a WebRTC connection for a call the caller is likely to start
   * (for example when the call button is hovered or the call screen opens),
   * or refresh one by passing its `ticket`. Only for models whose catalog
   * entry has `capabilities.instantConnect`. Nothing starts or is billed:
   * start the call with the returned ticket as `connectionTicket`, and the
   * server answers without contacting the provider again.
   */
  async prepareSessionRealtimeWebrtcConnection(
    workspaceId: string,
    sessionId: string,
    request: PrepareSessionRealtimeConnectionRequest,
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<PrepareSessionRealtimeConnectionResponse> {
    return await this.requestJson<PrepareSessionRealtimeConnectionResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime/webrtc/connections`,
      request,
      {},
      { signal: options.signal },
    );
  }

  /**
   * Open (or rotate) the provider WebSocket of an active realtime mode. The
   * response carries a short-lived client secret and the provider session.
   */
  async negotiateRealtimeWebsocket(
    workspaceId: string,
    sessionId: string,
    request: SessionRealtimeWebsocketRequest,
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<SessionRealtimeWebsocketResponse> {
    return await this.requestJson<SessionRealtimeWebsocketResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime/websocket`,
      request,
      {},
      { signal: options.signal },
    );
  }

  /** @deprecated Use negotiateRealtimeWebsocket; this alias route is served by the same handler. */
  async negotiateGatewayRealtime(
    workspaceId: string,
    sessionId: string,
    request: GatewayRealtimeConnectRequest,
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<GatewayRealtimeConnectResponse> {
    return await this.requestJson<GatewayRealtimeConnectResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime/gateway`,
      request,
      {},
      { signal: options.signal },
    );
  }

  /** @deprecated Use negotiateRealtimeWebsocket; this alias route is served by the same handler. */
  async negotiateXaiSubscriptionRealtime(
    workspaceId: string,
    sessionId: string,
    request: GatewayRealtimeConnectRequest,
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<GatewayRealtimeConnectResponse> {
    return await this.requestJson<GatewayRealtimeConnectResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime/supergrok`,
      request,
      {},
      { signal: options.signal },
    );
  }

  /** Promote a negotiated connection only after its browser data channel is ready. */
  async activateCodexRealtimeConnection(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    connectionId: string,
    request: ActivateCodexRealtimeConnectionRequest,
    options: { signal?: AbortSignal | undefined } = {},
  ): Promise<SessionRealtimeMutationResponse> {
    return await this.requestJson<SessionRealtimeMutationResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime/${realtimeId}/connections/${connectionId}/activate`,
      request,
      {},
      { signal: options.signal },
    );
  }

  /** Atomically enter realtime mode for this ordinary session. */
  async beginSessionRealtime(
    workspaceId: string,
    sessionId: string,
    request: BeginSessionRealtimeRequest,
  ): Promise<SessionRealtimeMutationResponse> {
    return await this.requestJson<SessionRealtimeMutationResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime`,
      request,
    );
  }

  /** Renew the exact authenticated browser owner's realtime lease. */
  async heartbeatSessionRealtime(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    request: RenewSessionRealtimeRequest,
  ): Promise<SessionRealtimeMutationResponse> {
    return await this.requestJson<SessionRealtimeMutationResponse>(
      "PATCH",
      `${sessionPath(workspaceId, sessionId)}/realtime/${realtimeId}/heartbeat`,
      request,
    );
  }

  /** Persist finalized V3 events, acknowledge delivery, and replay pending outbound context. */
  async syncSessionRealtimeLedger(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    request: SyncSessionRealtimeLedgerRequest,
  ): Promise<SyncSessionRealtimeLedgerResponse> {
    return await this.requestJson<SyncSessionRealtimeLedgerResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/realtime/${realtimeId}/sync`,
      request,
    );
  }

  /** End realtime mode and restore ordinary text workflow admission. */
  async endSessionRealtime(
    workspaceId: string,
    sessionId: string,
    realtimeId: string,
    request: EndSessionRealtimeRequest,
  ): Promise<SessionRealtimeMutationResponse> {
    return await this.requestJson<SessionRealtimeMutationResponse>(
      "DELETE",
      `${sessionPath(workspaceId, sessionId)}/realtime/${realtimeId}`,
      request,
    );
  }

  /** Authenticated realtime voice models and credential readiness. */
  async getWorkspaceRealtimeModelCatalog(
    workspaceId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<WorkspaceRealtimeModelCatalogResponse> {
    return await this.requestJson<WorkspaceRealtimeModelCatalogResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/realtime-model-catalog`,
      undefined,
      {},
      options,
    );
  }
}

/** Rigs: sandbox machine definitions, their versions and changes. @internal */
class RigsApi extends RealtimeApi {
  /** Images this deployment lets a workspace choose as its default sandbox image. */
  async listWorkspaceSandboxImages(workspaceId: string): Promise<WorkspaceSandboxImages> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/sandbox-images`);
  }

  // Workspace-scoped, versioned sandbox machine definitions. rigs:use gates read
  // + proposeRigChange; rigs:manage gates create / update / delete / activate.

  async listRigs(workspaceId: string): Promise<Rig[]> {
    return await this.requestJson<Rig[]>("GET", `/v1/workspaces/${workspaceId}/rigs`);
  }

  async createRig(workspaceId: string, request: CreateRigRequest): Promise<Rig> {
    return await this.requestJson<Rig>("POST", `/v1/workspaces/${workspaceId}/rigs`, request);
  }

  async getRig(workspaceId: string, rigId: string): Promise<Rig> {
    return await this.requestJson<Rig>("GET", `/v1/workspaces/${workspaceId}/rigs/${rigId}`);
  }

  async updateRig(workspaceId: string, rigId: string, request: UpdateRigRequest): Promise<Rig> {
    return await this.requestJson<Rig>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}`,
      request,
    );
  }

  /** Change where an organization Sandbox Environment works: every shared
   * workspace (`allowedWorkspaceIds: null`) or chosen ones, plus members'
   * Personal workspaces when switched on. Organization owners and admins only. */
  async updateRigReach(
    workspaceId: string,
    rigId: string,
    request: UpdateOrganizationComputeReachRequest,
  ): Promise<OrganizationComputeReachResponse> {
    return await this.requestJson<OrganizationComputeReachResponse>(
      "PUT",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}/reach`,
      request,
    );
  }

  /** Every organization Sandbox Environment, wherever it works, with where
   * each works. Organization owners only. `complete` as for machines. */
  async listOrganizationRigs(workspaceId: string): Promise<ListOrganizationRigsResponse> {
    return await this.requestJson<ListOrganizationRigsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/organization-rigs`,
    );
  }

  async deleteRig(workspaceId: string, rigId: string): Promise<void> {
    await this.requestJson<unknown>("DELETE", `/v1/workspaces/${workspaceId}/rigs/${rigId}`);
  }

  async listRigVersions(workspaceId: string, rigId: string): Promise<RigVersion[]> {
    return await this.requestJson<RigVersion[]>(
      "GET",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}/versions`,
    );
  }

  /** Roll the active version to an existing one (rollback / promote-activate). */
  async activateRigVersion(
    workspaceId: string,
    rigId: string,
    versionId: string,
  ): Promise<RigVersion> {
    return await this.requestJson<RigVersion>(
      "POST",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}/versions/${versionId}/activate`,
    );
  }

  async listRigChanges(workspaceId: string, rigId: string): Promise<RigChange[]> {
    return await this.requestJson<RigChange[]>(
      "GET",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}/changes`,
    );
  }

  /** Propose a change against the rig's active version (rigs:use). */
  async proposeRigChange(
    workspaceId: string,
    rigId: string,
    request: ProposeRigChangeRequest,
  ): Promise<RigChange> {
    return await this.requestJson<RigChange>(
      "POST",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}/changes`,
      request,
    );
  }

  async getRigChange(workspaceId: string, rigId: string, changeId: string): Promise<RigChange> {
    return await this.requestJson<RigChange>(
      "GET",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}/changes/${changeId}`,
    );
  }

  /**
   * Re-run verification for a change (rigs:use). Verification is asynchronous:
   * this returns the change immediately with status `verifying`; poll
   * `getRigChange`/`listRigChanges` for the terminal outcome + logs.
   */
  async verifyRigChange(workspaceId: string, rigId: string, changeId: string): Promise<RigChange> {
    return await this.requestJson<RigChange>(
      "POST",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}/changes/${changeId}/verify`,
    );
  }

  /**
   * Promote a verified `definition_edit` change into a new active rig version
   * (rigs:manage). Only valid once the change's verification passed; returns the
   * newly minted version.
   */
  async promoteRigChange(
    workspaceId: string,
    rigId: string,
    changeId: string,
  ): Promise<RigVersion> {
    return await this.requestJson<RigVersion>(
      "POST",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}/changes/${changeId}/promote`,
    );
  }

  /**
   * Re-run the active version's checks in a clean throwaway sandbox (rigs:use).
   * Asynchronous — returns the version id being verified; the outcome lands on
   * the version's audit trail.
   */
  async verifyRig(workspaceId: string, rigId: string): Promise<{ ok: boolean; versionId: string }> {
    return await this.requestJson<{ ok: boolean; versionId: string }>(
      "POST",
      `/v1/workspaces/${workspaceId}/rigs/${rigId}/verify`,
    );
  }

  async setWorkspaceDefaultRig(
    workspaceId: string,
    request: SetWorkspaceDefaultRigRequest,
  ): Promise<Workspace> {
    return await this.requestJson<Workspace>(
      "PUT",
      `/v1/workspaces/${workspaceId}/default-rig`,
      request,
    );
  }
}

/** Files, Git, captures, terminals and live views of a session's sandbox. @internal */
class SandboxApi extends RigsApi {
  // FileSystem (Pierre tree), Git (Pierre diff), Terminal (exec + PTY). Each is a
  // synchronous API-direct point query; the fs.changed/git.changed/terminal.pty.*
  // notifications + the PTY output stream arrive on the existing event SSE.

  /** FileSystem: list a directory tree (feeds the Pierre file tree). */
  async fsList(
    workspaceId: string,
    sessionId: string,
    request: FsListRequest = {},
    options: OpenGeniRequestOptions = {},
  ): Promise<FsListResponse> {
    return await this.requestJson<FsListResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/fs/list`,
      request,
      {},
      options,
    );
  }

  /** FileSystem: hydrate several independent directories behind one sandbox lease. */
  async fsListBatch(
    workspaceId: string,
    sessionId: string,
    request: FsListBatchRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<FsListBatchResponse> {
    return await this.requestJson<FsListBatchResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/fs/list-batch`,
      request,
      {},
      options,
    );
  }

  /** FileSystem: read a file (text or base64; binary-safe, size-capped). */
  async fsRead(
    workspaceId: string,
    sessionId: string,
    request: FsReadRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<FsReadResponse> {
    return await this.requestJson<FsReadResponse>(
      "POST",
      request.workspaceOnly
        ? `${sessionPath(workspaceId, sessionId)}/fs/read-workspace`
        : `${sessionPath(workspaceId, sessionId)}/fs/read`,
      request,
      {},
      options,
    );
  }

  /** Publish one exact sandbox file into permanent workspace artifact storage.
   * A large file uploads from the sandbox itself; while it is still moving,
   * the request is repeated (following the same upload) until the receipt,
   * or until `options.signal` aborts, which stops waiting, not the upload. */
  async publishSandboxFileArtifact(
    workspaceId: string,
    sessionId: string,
    request: PublishSandboxFileArtifactRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<SandboxFileArtifactReceipt> {
    for (;;) {
      const response = await this.requestJson<
        SandboxFileArtifactReceipt | SandboxFileArtifactUploadProgress
      >(
        "POST",
        `${sessionPath(workspaceId, sessionId)}/artifacts/publish`,
        request,
        { respondAsync: "true" },
        options,
      );
      if (response.type !== "sandbox_file_upload") return response;
      await abortableReadRetryDelay(response.retryAfterMs, options.signal);
    }
  }

  /** FileSystem: write a file (last-writer-wins; emits fs.changed). */
  async fsWrite(
    workspaceId: string,
    sessionId: string,
    request: FsWriteRequest,
  ): Promise<FsWriteResponse> {
    return await this.requestJson<FsWriteResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/fs/write`,
      request,
    );
  }

  /** FileSystem: delete a path (emits fs.changed). */
  async fsDelete(
    workspaceId: string,
    sessionId: string,
    request: FsDeleteRequest,
  ): Promise<FsDeleteResponse> {
    return await this.requestJson<FsDeleteResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/fs/delete`,
      request,
    );
  }

  /** FileSystem: move/rename a path (emits fs.changed; 409 if destination exists and overwrite is false). */
  async fsMove(
    workspaceId: string,
    sessionId: string,
    request: FsMoveRequest,
  ): Promise<FsMoveResponse> {
    return await this.requestJson<FsMoveResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/fs/move`,
      request,
    );
  }

  /** FileSystem: create a directory (emits fs.changed; recursive defaults to true). */
  async fsMkdir(
    workspaceId: string,
    sessionId: string,
    request: FsMkdirRequest,
  ): Promise<FsMkdirResponse> {
    return await this.requestJson<FsMkdirResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/fs/mkdir`,
      request,
    );
  }

  /** Git: working-tree/index status (the Pierre file-status feed). */
  async gitStatus(
    workspaceId: string,
    sessionId: string,
    request: GitStatusRequest = {},
    options: OpenGeniRequestOptions = {},
  ): Promise<GitStatusResponse> {
    return await this.requestJson<GitStatusResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/git/status`,
      request,
      {},
      options,
    );
  }

  /** Git: structured diff hunks (the Pierre diff feed). */
  async gitDiff(
    workspaceId: string,
    sessionId: string,
    request: GitDiffRequest = {},
    options: OpenGeniRequestOptions = {},
  ): Promise<GitDiffResponse> {
    return await this.requestJson<GitDiffResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/git/diff`,
      request,
      {},
      options,
    );
  }

  /** Git: read status and optional diffs for several repositories behind one sandbox lease. */
  async gitReadBatch(
    workspaceId: string,
    sessionId: string,
    request: GitReadBatchRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<GitReadBatchResponse> {
    return await this.requestJson<GitReadBatchResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/git/read-batch`,
      request,
      {},
      options,
    );
  }

  /** Git: commit log. */
  async gitLog(
    workspaceId: string,
    sessionId: string,
    request: GitLogRequest = {},
  ): Promise<GitLogResponse> {
    return await this.requestJson<GitLogResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/git/log`,
      request,
    );
  }

  /** Git: show a commit (diff vs first parent) or fetch a raw blob at a ref. */
  async gitShow(
    workspaceId: string,
    sessionId: string,
    request: GitShowRequest,
  ): Promise<GitShowResponse> {
    return await this.requestJson<GitShowResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/git/show`,
      request,
    );
  }

  /** Workspace capture: the latest turn-end snapshot of the session's workspace
   *  (tree + per-repo diff + file after-image refs), served from durable storage
   *  WITHOUT warming a machine — the workbench cold-paint source. Returns
   *  `{available:false}` when no capture exists yet (fall back to the live path). */
  async getWorkspaceCapture(
    workspaceId: string,
    sessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<GetWorkspaceCaptureResponse> {
    return await this.requestJson<GetWorkspaceCaptureResponse>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/workspace/capture`,
      undefined,
      {},
      options,
    );
  }

  /** Workspace capture: a single file's after-image from the capture (revision
   *  pins a specific one; omitted → latest). Content is inline for small files,
   *  else a short-TTL signed URL; a tooLarge file returns metadata only. */
  async getWorkspaceCaptureFile(
    workspaceId: string,
    sessionId: string,
    path: string,
    revision?: number,
    options: OpenGeniRequestOptions = {},
  ): Promise<GetWorkspaceCaptureFileResponse> {
    const query: Record<string, string> = { path };
    if (revision !== undefined) query.revision = String(revision);
    return await this.requestJson<GetWorkspaceCaptureFileResponse>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/workspace/capture/file`,
      undefined,
      query,
      options,
    );
  }

  /** Terminal: run a bounded command, returning buffered stdout/stderr inline. */
  async terminalExec(
    workspaceId: string,
    sessionId: string,
    request: TerminalExecRequest,
  ): Promise<TerminalExecResponse> {
    return await this.requestJson<TerminalExecResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/terminal/exec`,
      request,
    );
  }

  /** Terminal: open an interactive PTY. Output streams on the event SSE as
   *  terminal.pty.output.delta; drive it with terminalPtyWrite. */
  async terminalPtyOpen(
    workspaceId: string,
    sessionId: string,
    request: PtyOpenRequest = {},
  ): Promise<PtyOpenResponse> {
    return await this.requestJson<PtyOpenResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/terminal/pty`,
      request,
    );
  }

  /** Terminal: send stdin to an open PTY (output rides A1). */
  async terminalPtyWrite(
    workspaceId: string,
    sessionId: string,
    request: PtyWriteRequest,
  ): Promise<void> {
    await this.requestVoid(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/terminal/pty/write`,
      request,
    );
  }

  /** Terminal: resize an open PTY. */
  async terminalPtyResize(
    workspaceId: string,
    sessionId: string,
    request: PtyResizeRequest,
  ): Promise<void> {
    await this.requestVoid(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/terminal/pty/resize`,
      request,
    );
  }

  /** Terminal: close an open PTY (idempotent). */
  async terminalPtyClose(
    workspaceId: string,
    sessionId: string,
    request: PtyCloseRequest,
  ): Promise<void> {
    await this.requestVoid(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/terminal/pty/close`,
      request,
    );
  }

  // The capability doc is the single source of UI truth (degradation is always a
  // value, never a crash). The desktop pixel plane (Channel B) is gated behind an
  // un-redacted-acknowledgment + a viewer holder; the structured terminal/files/
  // git surfaces (Channel A) ride the methods above and the event SSE.

  /** Read the negotiated capability doc for a session WITHOUT acquiring a viewer
   *  holder (no warm, no spawn). Drives capability-gated rendering: which
   *  surfaces mount, the per-surface unavailability reasons, and the lease
   *  liveness the client polls on while `cold`/`warming`. The desktop URL/token
   *  are minted in-process only when the box is warm AND the principal has
   *  acknowledged the un-redacted plane. */
  async getStreamCapabilities(
    workspaceId: string,
    sessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<SessionCapabilities> {
    return await this.requestJson<SessionCapabilities>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/stream-capabilities`,
      undefined,
      {},
      options,
    );
  }

  /** Record the calling principal's acknowledgment of the un-redacted desktop
   *  pixel plane (and, when the box is shared, the shared-exposure disclosure).
   *  The desktop viewer-attach path returns 409 until this is recorded. */
  async acknowledgeStream(
    workspaceId: string,
    sessionId: string,
    request: AcknowledgeStreamRequest = {},
  ): Promise<AcknowledgeStreamResponse> {
    return await this.requestJson<AcknowledgeStreamResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/stream-capabilities/acknowledge`,
      request,
    );
  }

  /** Attach a viewer holder (refcounted liveness — keeps the box warm while
   *  watched/used), spinning the box up in-process when cold. Exact plane flags
   *  mint only the requested short-lived credentials and enforce that plane's
   *  permission. `desktop:true` alone carries the un-redacted/shared consent
   *  gate. An entirely omitted plane set retains the legacy terminal-only
   *  meaning; current clients should send all three flags. */
  async attachViewer(
    workspaceId: string,
    sessionId: string,
    request: AttachViewerRequest = {},
    options: OpenGeniRequestOptions = {},
  ): Promise<AttachViewerResponse> {
    return await this.requestJson<AttachViewerResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/viewers`,
      request,
      {},
      options,
    );
  }

  /** Heartbeat a viewer holder (Channel-A app-level liveness). A closed laptop
   *  stops sending these → the reaper drops the holder within ~90s. Echoes
   *  `leaseEpoch` so a superseded epoch is rejected (`alive:false` → re-attach). */
  async heartbeatViewer(
    workspaceId: string,
    sessionId: string,
    viewerId: string,
    request: ViewerHeartbeatRequest,
  ): Promise<ViewerHeartbeatResponse> {
    return await this.requestJson<ViewerHeartbeatResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/viewers/${viewerId}/heartbeat`,
      request,
    );
  }

  /** Detach a viewer (delete this holder; idempotent delete-my-row). */
  async detachViewer(workspaceId: string, sessionId: string, viewerId: string): Promise<void> {
    await this.requestVoid("DELETE", `${sessionPath(workspaceId, sessionId)}/viewers/${viewerId}`);
  }
}

/** Scheduled tasks and their runs. @internal */
class ScheduledTasksApi extends SandboxApi {
  async listScheduledTasks(
    workspaceId: string,
    options: {
      limit?: number;
      offset?: number;
      sessionId?: string;
      /** Only automations whose runs are chats with this agent. */
      agentId?: string;
      /**
       * Extra per-automation data to add to each one. `runSummary`: its recent
       * run history (`ScheduledTask.runSummary`). Servers that predate it
       * ignore it.
       */
      include?: ReadonlyArray<"runSummary">;
    } = {},
  ): Promise<ScheduledTask[]> {
    return await this.requestJson<ScheduledTask[]>(
      "GET",
      `/v1/workspaces/${workspaceId}/scheduled-tasks`,
      undefined,
      {
        ...(options.offset !== undefined ? { offset: String(options.offset) } : {}),
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options.agentId ? { agentId: options.agentId } : {}),
        ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
        ...(options.include?.length ? { include: options.include.join(",") } : {}),
      },
    );
  }

  async getScheduledTask(workspaceId: string, taskId: string): Promise<ScheduledTask> {
    return await this.requestJson<ScheduledTask>(
      "GET",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/${taskId}`,
    );
  }

  /**
   * Channels a person may choose as a scheduled task's fixed Slack destination:
   * active, non-shared channels the selected Opengeni bot already belongs to.
   */
  async listScheduledTaskSlackChannels(
    workspaceId: string,
    connectionId: string,
    cursor?: string,
  ): Promise<SlackReactionChannelListResponse> {
    const query = new URLSearchParams({ connectionId });
    if (cursor) query.set("cursor", cursor);
    return await this.requestJson<SlackReactionChannelListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/scheduled-task-slack-channels?${query}`,
    );
  }

  async createScheduledTask(
    workspaceId: string,
    request: CreateScheduledTaskRequest,
  ): Promise<ScheduledTask> {
    return await this.requestJson<ScheduledTask>(
      "POST",
      `/v1/workspaces/${workspaceId}/scheduled-tasks`,
      normalizeScheduledTaskMachineTarget(request),
    );
  }

  async updateScheduledTask(
    workspaceId: string,
    taskId: string,
    request: UpdateScheduledTaskRequest,
  ): Promise<ScheduledTask> {
    return await this.requestJson<ScheduledTask>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/${taskId}`,
      normalizeScheduledTaskMachineTarget(request),
    );
  }

  async pauseScheduledTask(workspaceId: string, taskId: string): Promise<ScheduledTask> {
    return await this.requestJson<ScheduledTask>(
      "POST",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/${taskId}/pause`,
    );
  }

  /** Admins: other people's Only me schedules, as summaries without names or prompts. */
  async listPrivateScheduledTaskSummaries(
    workspaceId: string,
  ): Promise<{ schedules: PrivateScheduledTaskSummary[] }> {
    return await this.requestJson<{ schedules: PrivateScheduledTaskSummary[] }>(
      "GET",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/private-summaries`,
    );
  }

  /** Admins: pause someone else's Only me schedule. Only its owner can resume it. */
  async pausePrivateScheduledTask(
    workspaceId: string,
    taskId: string,
  ): Promise<PrivateScheduledTaskSummary> {
    return await this.requestJson<PrivateScheduledTaskSummary>(
      "POST",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/private-summaries/${taskId}/pause`,
    );
  }

  async resumeScheduledTask(workspaceId: string, taskId: string): Promise<ScheduledTask> {
    return await this.requestJson<ScheduledTask>(
      "POST",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/${taskId}/resume`,
    );
  }

  /**
   * Fire the task immediately (manual trigger), independent of its schedule.
   * Pass a stable `triggerId` to make a retried trigger idempotent — the same
   * token charges once and starts one run. Omit it and each call is distinct.
   */
  async triggerScheduledTask(
    workspaceId: string,
    taskId: string,
    options: { triggerId?: string } = {},
  ): Promise<ScheduledTask> {
    return await this.requestJson<ScheduledTask>(
      "POST",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/${taskId}/trigger`,
      options.triggerId ? { triggerId: options.triggerId } : undefined,
    );
  }

  async deleteScheduledTask(workspaceId: string, taskId: string): Promise<void> {
    await this.requestJson<unknown>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/${taskId}`,
    );
  }

  async listScheduledTaskRuns(
    workspaceId: string,
    taskId: string,
    options: { limit?: number } = {},
  ): Promise<ScheduledTaskRun[]> {
    return await this.requestJson<ScheduledTaskRun[]>(
      "GET",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/${taskId}/runs`,
      undefined,
      {
        ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
      },
    );
  }

  /**
   * Re-freeze a task's connectors, connector accounts and Opengeni tool policy
   * with the signed-in caller's current authority. Pass the `executionDigest`
   * of the task whose `policyDrift` was reviewed; a changed task returns 409.
   */
  async refreshScheduledTaskAccess(
    workspaceId: string,
    taskId: string,
    request: RefreshScheduledTaskAccessRequest,
  ): Promise<ScheduledTask> {
    return await this.requestJson<ScheduledTask>(
      "POST",
      `/v1/workspaces/${workspaceId}/scheduled-tasks/${taskId}/refresh-access`,
      request,
    );
  }

  /** Schedules the caller can act on whose latest run could not use a connector. */
  async listScheduledTaskAccessAttention(
    workspaceId: string,
  ): Promise<ScheduledTaskAccessAttention[]> {
    const response = await this.requestJson<{
      tasks: ScheduledTaskAccessAttention[];
    }>("GET", `/v1/workspaces/${workspaceId}/scheduled-tasks/attention`);
    return response.tasks;
  }
}

/** Queue, drafts, pause and resume, retries and context controls of a session. @internal */
class SessionControlApi extends ScheduledTasksApi {
  /**
   * As the owner of the personal machine a chat runs on, let the agent
   * continue with other people's waiting results (see
   * `SessionMachineAccess.waitingWork`) under your own authority. Resume the
   * blocked chat afterwards so it runs.
   */
  async continueSessionWaitingWork(
    workspaceId: string,
    sessionId: string,
  ): Promise<ContinueSessionWaitingWorkResponse> {
    return await this.requestJson<ContinueSessionWaitingWorkResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/waiting-work/continue`,
      {},
    );
  }

  async pauseSession(
    workspaceId: string,
    sessionId: string,
    options: {
      reason?: string;
      clientEventId?: string;
      expectedControlEtag?: string;
    } = {},
  ): Promise<SessionControlResponse> {
    return await this.controlSession(workspaceId, sessionId, {
      action: "pause",
      clientEventId: options.clientEventId ?? crypto.randomUUID(),
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.expectedControlEtag ? { expectedControlEtag: options.expectedControlEtag } : {}),
    });
  }

  /**
   * Stop what the session and the sessions it started are doing now. The
   * running response ends as stopped, questions and approvals close, an
   * active goal pauses and queued messages return to the composer of whoever
   * sent them.
   * The session is not paused: nothing starts again until a new message.
   *
   * With `expectOnlyReply`, it stops only when all it would end is the
   * session's own reply. If sub-sessions are working or background commands
   * run in the session or its sub-sessions, nothing stops and it throws an
   * `OpenGeniApiError` with status 409, code `stop_needs_confirmation` and
   * `details.subSessionCount` / `details.backgroundCommandCount`; read them
   * with `stopNeedsConfirmation`.
   */
  async stopSession(
    workspaceId: string,
    sessionId: string,
    options: { reason?: string; clientEventId?: string; expectOnlyReply?: boolean } = {},
  ): Promise<SessionControlResponse> {
    // The same control route; controlSession's own signature stays unchanged.
    return await this.requestSessionCommand<SessionControlResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/control`,
      {
        action: "stop",
        clientEventId: options.clientEventId ?? crypto.randomUUID(),
        ...(options.reason ? { reason: options.reason } : {}),
        ...(options.expectOnlyReply === true ? { expectOnlyReply: true } : {}),
      },
    );
  }

  /**
   * Read the session's prompt queue. Concurrent reads share one request; pass
   * `fresh` after a change you observed so the read starts no earlier than
   * this call instead of joining an older one still in flight.
   */
  async getQueue(
    workspaceId: string,
    sessionId: string,
    options: GetSessionOptions = {},
  ): Promise<SessionQueueSnapshot> {
    const path = `${sessionPath(workspaceId, sessionId)}/queue`;
    return await this.sharedRead(
      path,
      () => this.requestSessionCommand<SessionQueueSnapshot>("GET", path),
      options,
    );
  }

  async moveQueueItem(
    workspaceId: string,
    sessionId: string,
    turnId: string,
    request: MoveSessionQueueItemRequest,
  ): Promise<SessionQueueMutationResponse> {
    return await this.requestSessionCommand<SessionQueueMutationResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/queue/${turnId}/move`,
      request,
    );
  }

  async editQueueItem(
    workspaceId: string,
    sessionId: string,
    turnId: string,
    request: EditSessionQueueItemRequest,
  ): Promise<SessionQueueMutationResponse> {
    return await this.requestSessionCommand<SessionQueueMutationResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/queue/${turnId}/edit`,
      request,
    );
  }

  async steerQueueItem(
    workspaceId: string,
    sessionId: string,
    turnId: string,
    request: SteerSessionQueueItemRequest,
  ): Promise<SessionQueueMutationResponse> {
    return await this.requestSessionCommand<SessionQueueMutationResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/queue/${turnId}/steer`,
      request,
    );
  }

  async deleteQueueItem(
    workspaceId: string,
    sessionId: string,
    turnId: string,
    request: DeleteSessionQueueItemRequest,
  ): Promise<SessionQueueMutationResponse> {
    return await this.requestSessionCommand<SessionQueueMutationResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/queue/${turnId}/delete`,
      request,
    );
  }

  async getComposerDraft(
    workspaceId: string,
    sessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<ComposerDraft> {
    return await this.requestSessionCommand<ComposerDraft>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/composer-draft`,
      undefined,
      options,
    );
  }

  async saveComposerDraft(
    workspaceId: string,
    sessionId: string,
    request: SaveComposerDraftRequest,
  ): Promise<ComposerDraft> {
    return await this.requestSessionCommand<ComposerDraft>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/composer-draft`,
      request,
    );
  }

  async submitComposerDraft(
    workspaceId: string,
    sessionId: string,
    request: SubmitComposerDraftRequest,
  ): Promise<SubmitComposerDraftResponse> {
    return await this.requestSessionCommand<SubmitComposerDraftResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/composer-draft/submit`,
      withMessageTimeZone(request, this.options.messageTimeZone).body,
    );
  }

  /** Inspect bounded checkpoint recovery eligibility without changing session state. */
  async getSandboxRecovery(
    workspaceId: string,
    sessionId: string,
  ): Promise<SandboxRecoveryProjection> {
    return this.requestJson("GET", `${sessionPath(workspaceId, sessionId)}/sandbox-recovery`);
  }

  /** Restore only the explicitly selected checkpoint; never retry a command. */
  async recoverSandbox(
    workspaceId: string,
    sessionId: string,
    request: SandboxRecoveryRequest,
  ): Promise<SandboxRecoveryResponse> {
    return this.requestSessionCommand(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/sandbox-recovery`,
      request,
    );
  }

  /** Retry the exact failed turn. Keep clientEventId unchanged on transport retries. */
  async retrySession(
    workspaceId: string,
    sessionId: string,
    request: SessionRetryRequest,
  ): Promise<SessionRetryResponse> {
    return await this.requestSessionCommand<SessionRetryResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/retry`,
      request,
    );
  }

  async controlSession(
    workspaceId: string,
    sessionId: string,
    request: {
      action: "pause" | "resume" | "cancel";
      reason?: string;
      clientEventId: string;
      expectedControlEtag?: string;
    },
  ): Promise<SessionControlResponse> {
    return await this.requestSessionCommand<SessionControlResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/control`,
      request,
    );
  }

  async resumeSession(
    workspaceId: string,
    sessionId: string,
    options: {
      reason?: string;
      clientEventId?: string;
      expectedControlEtag?: string;
    } = {},
  ): Promise<SessionControlResponse> {
    return await this.controlSession(workspaceId, sessionId, {
      action: "resume",
      clientEventId: options.clientEventId ?? crypto.randomUUID(),
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.expectedControlEtag ? { expectedControlEtag: options.expectedControlEtag } : {}),
    });
  }

  /**
   * Terminally cancel a session subtree. Unlike pause, cancellation drains
   * queued work and permanently fences new prompts for the session and every
   * descendant.
   */
  async cancelSession(
    workspaceId: string,
    sessionId: string,
    options: {
      reason?: string;
      clientEventId?: string;
      expectedControlEtag?: string;
    } = {},
  ): Promise<SessionControlResponse> {
    return await this.controlSession(workspaceId, sessionId, {
      action: "cancel",
      clientEventId: options.clientEventId ?? crypto.randomUUID(),
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.expectedControlEtag ? { expectedControlEtag: options.expectedControlEtag } : {}),
    });
  }

  async setWorkspacePauseTimer(
    workspaceId: string,
    request: import("./types").WorkspacePauseTimerRequest,
  ): Promise<{ ok: boolean }> {
    return await this.requestJson("POST", `/v1/workspaces/${workspaceId}/pause-timer`, request);
  }

  async setWorkspaceInferenceState(
    workspaceId: string,
    request: {
      action: "pause" | "resume";
      reason?: string;
      clientEventId: string;
      expectedRevision?: number;
    },
  ): Promise<WorkspaceInferenceControlResponse> {
    return await this.requestJson<WorkspaceInferenceControlResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/inference-control`,
      request,
    );
  }

  /**
   * Steer: atomically put this prompt at the head and supersede the current
   * inference. The client performs one request and renders server order.
   *
   * `options.delivery: "steer_or_send"` lets the server decide atomically
   * with the session's turn state: it steers while a turn runs (or is about
   * to start) and otherwise sends, so the message reaches a running turn
   * however stale your view of the session is. The response's `routing` says
   * which: `accepted_for_steering` for a Steer, otherwise a Send. Servers
   * older than this option reject it with a 422 that names `delivery`.
   *
   * `options.delivery: "add_or_send"` adds the message to the running turn
   * without replacing it: that turn reads it at its next model step, after
   * the step in flight, and keeps its pending approvals and questions. It
   * needs only Send's permission and is never a Steer. The response's `turn`
   * is the message's own turn: when the running turn reads it, that turn ends
   * `superseded` with `targetTurnId` (and `metadata.addToTurnId`) naming the
   * running turn, whose answer covers the message; otherwise (no turn
   * running, another sender's or settings' turn, or the turn ended first) it
   * runs as its own turn, exactly like a Send. Servers older than this
   * option reject it with a 422 that names `delivery`; send it with
   * `sendMessage` then.
   */
  async steerMessage(
    workspaceId: string,
    sessionId: string,
    message: string | SendMessageInput,
    options: { delivery?: "steer" | "steer_or_send" | "add_or_send" | undefined } = {},
  ): Promise<SteerMessageResult> {
    const text = typeof message === "string" ? { text: message } : message;
    assertNoMessageTools(text);
    const input = options.delivery === undefined ? text : { ...text, delivery: options.delivery };
    const path = `${sessionPath(workspaceId, sessionId)}/steer`;
    const { body, automatic } = withMessageTimeZone(input, this.options.messageTimeZone);
    try {
      return await this.requestSessionCommand<SteerMessageResult>("POST", path, body);
    } catch (error) {
      if (!automatic || !rejectsMessageTimeZoneField(error)) throw error;
      return await this.requestSessionCommand<SteerMessageResult>(
        "POST",
        path,
        withoutMessageTimeZone(body),
      );
    }
  }

  /**
   * Clear the session's conversation context. Destructive and audit-preserving:
   * the server supersedes (never deletes) the live history and emits a
   * `session.context.cleared` event. Refused (409) while a turn is in flight or
   * awaiting action. `confirm:true` is sent so an accidental call cannot wipe
   * context — the destructive intent is explicit on the wire.
   */
  async clearSessionContext(workspaceId: string, sessionId: string): Promise<void> {
    await this.requestVoid("POST", `${sessionPath(workspaceId, sessionId)}/context/clear`, {
      confirm: true,
    });
  }

  /** Request one durable portable compaction at the next safe model boundary. */
  async compactSessionContext(
    workspaceId: string,
    sessionId: string,
  ): Promise<CompactSessionContextResult> {
    return await this.requestJson<CompactSessionContextResult>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/context/compact`,
      {},
    );
  }
}

/** Turns and the session event stream: reading, sending, answering and following it. @internal */
class SessionEventsApi extends SessionControlApi {
  async listTurns(
    workspaceId: string,
    sessionId: string,
    options: {
      limit?: number;
      latestStarted?: boolean;
      signal?: AbortSignal | undefined;
    } = {},
  ): Promise<SessionTurn[]> {
    return await this.requestJson<SessionTurn[]>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/turns`,
      undefined,
      {
        ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
        ...(options.latestStarted ? { latestStarted: "1" } : {}),
      },
      { signal: options.signal },
    );
  }

  /** Newest turn that durably emitted `turn.started`, or null before any admission. */
  async getLatestStartedTurn(
    workspaceId: string,
    sessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<SessionTurn | null> {
    const turns = await this.listTurns(workspaceId, sessionId, {
      latestStarted: true,
      signal: options.signal,
    });
    return turns[0] ?? null;
  }

  /**
   * Return the events from one bounded page. With no cursor, this uses the safe
   * semantic monitoring tail; pass explicit forensic options and a cursor for
   * retained audit replay. Use `listEventPage` when projection, coverage, or
   * resume-cursor facts are required.
   */
  async listEvents(
    workspaceId: string,
    sessionId: string,
    options: SessionEventListOptions = {},
  ): Promise<SessionEvent[]> {
    return (await this.listEventPage(workspaceId, sessionId, options)).events;
  }

  /** Bounded durable/monitoring page plus exact projection and cursor facts. */
  async listEventPage(
    workspaceId: string,
    sessionId: string,
    options: SessionEventCompactResultOptions,
  ): Promise<SessionEventCompactResult | null>;
  async listEventPage(
    workspaceId: string,
    sessionId: string,
    options?: SessionEventListOptions,
  ): Promise<SessionEventPage>;
  async listEventPage(
    workspaceId: string,
    sessionId: string,
    options: SessionEventListOptions | SessionEventCompactResultOptions = {},
  ): Promise<SessionEventPage | SessionEventCompactResult | null> {
    if (
      options.latest &&
      ["includeTypes", "excludeTypes", "includeClasses", "excludeClasses"].some((name) =>
        Object.prototype.hasOwnProperty.call(options, name),
      )
    ) {
      throw new TypeError("latest cannot be combined with event filters");
    }
    if (options.resultMode === "compact" && !options.latest) {
      throw new TypeError("resultMode=compact requires latest");
    }
    const listOptions: SessionEventListOptions | null =
      options.resultMode === "compact" ? null : options;
    const correlationId = crypto.randomUUID();
    const response = await this.fetchImpl(
      this.url(`${sessionPath(workspaceId, sessionId)}/events`, {
        ...(listOptions?.after !== undefined ? { after: String(listOptions.after) } : {}),
        ...(listOptions?.before !== undefined ? { before: String(listOptions.before) } : {}),
        ...(listOptions?.limit !== undefined ? { limit: String(listOptions.limit) } : {}),
        ...(listOptions?.compact ? { compact: "1" } : {}),
        ...(options.mode ? { mode: options.mode } : {}),
        ...(listOptions?.direction ? { direction: listOptions.direction } : {}),
        ...(options.payloadMode ? { payloadMode: options.payloadMode } : {}),
        ...(options.resultMode ? { resultMode: options.resultMode } : {}),
        ...(listOptions?.includeTypes?.length
          ? { includeTypes: listOptions.includeTypes.join(",") }
          : {}),
        ...(listOptions?.excludeTypes?.length
          ? { excludeTypes: listOptions.excludeTypes.join(",") }
          : {}),
        ...(listOptions?.includeClasses?.length
          ? { includeClasses: listOptions.includeClasses.join(",") }
          : {}),
        ...(listOptions?.excludeClasses?.length
          ? { excludeClasses: listOptions.excludeClasses.join(",") }
          : {}),
        ...(listOptions?.presentedToolCalls === "include" ? { presentedToolCalls: "include" } : {}),
        ...(listOptions?.toolOutputs === "preview" ? { toolOutputs: "preview" } : {}),
        ...(options.latest ? { latest: options.latest } : {}),
      }),
      {
        method: "GET",
        headers: { ...this.headers(correlationId), Accept: "application/json" },
        ...(listOptions?.signal ? { signal: listOptions.signal } : {}),
      },
    );
    assertApiContractResponse(response, this.apiContractStrict);
    if (!response.ok) {
      throw await apiErrorFromResponse(response, {
        method: "GET",
        correlationId,
      });
    }
    await assertJsonResponse(response, { method: "GET", correlationId });
    const body = await response.json();
    if (options.resultMode === "compact") {
      return body as SessionEventCompactResult;
    }
    const events = body as SessionEvent[];
    const requiredHeaders = [
      "X-OpenGeni-Has-More",
      "X-OpenGeni-Page-Bytes",
      "X-OpenGeni-Page-Max-Bytes",
      "X-OpenGeni-Page-Truncated",
      "X-OpenGeni-Event-Mode",
      "X-OpenGeni-Event-Direction",
      "X-OpenGeni-Payload-Mode",
      "X-OpenGeni-Forensic-Exact",
      ...(events.length ? ["X-OpenGeni-Covered-First", "X-OpenGeni-Covered-Last"] : []),
      ...(listOptions?.presentedToolCalls === "include" && !options.latest
        ? [SESSION_EVENT_CONVERSATION_FILTER_HEADER]
        : []),
      ...(response.headers.get("X-OpenGeni-Has-More") === "true"
        ? [
            response.headers.get("X-OpenGeni-Event-Direction") === "after"
              ? "X-OpenGeni-Next-After"
              : "X-OpenGeni-Next-Before",
          ]
        : []),
    ];
    const missingHeaders = requiredHeaders.filter((name) => response.headers.get(name) === null);
    if (missingHeaders.length && !this.warnedMissingResponseHeaders) {
      this.warnedMissingResponseHeaders = true;
      console.warn(
        "[Opengeni] History response headers are missing or unreadable: " +
          missingHeaders.join(", ") +
          ". History paging and conversation filtering may be degraded. " +
          "For a relay, preserve OPENGENI_BROWSER_RESPONSE_HEADERS from @opengeni/sdk " +
          "and include them in Access-Control-Expose-Headers. Older APIs may not provide them.",
      );
    }
    const integerHeader = (name: string): number | null => {
      const raw = response.headers.get(name);
      if (raw === null) return null;
      const value = Number(raw);
      return Number.isSafeInteger(value) && value >= 0 ? value : null;
    };
    const mode =
      response.headers.get("X-OpenGeni-Event-Mode") === "forensic" ? "forensic" : "monitoring";
    const direction =
      response.headers.get("X-OpenGeni-Event-Direction") === "after" ? "after" : "before";
    const payloadHeader = response.headers.get("X-OpenGeni-Payload-Mode");
    const payloadMode =
      payloadHeader === "none" || payloadHeader === "full" ? payloadHeader : "summary";
    const first = integerHeader("X-OpenGeni-Covered-First");
    const last = integerHeader("X-OpenGeni-Covered-Last");
    const bytes =
      integerHeader("X-OpenGeni-Page-Bytes") ??
      new TextEncoder().encode(JSON.stringify(events)).byteLength;
    const maxBytes = integerHeader("X-OpenGeni-Page-Max-Bytes") ?? 1024 * 1024;
    const truncatedByHeader = response.headers.get("X-OpenGeni-Truncated-By");
    const truncatedBy =
      truncatedByHeader === "count" ||
      truncatedByHeader === "bytes" ||
      truncatedByHeader === "http_bytes"
        ? truncatedByHeader
        : null;
    return {
      events,
      mode,
      payloadMode,
      direction,
      bytes,
      maxBytes,
      truncated: response.headers.get("X-OpenGeni-Page-Truncated") === "true",
      hasMore: response.headers.get("X-OpenGeni-Has-More") === "true",
      truncatedBy,
      coveredSequence: first === null || last === null ? null : { first, last },
      nextAfter: integerHeader("X-OpenGeni-Next-After"),
      nextBefore: integerHeader("X-OpenGeni-Next-Before"),
      forensicExact: response.headers.get("X-OpenGeni-Forensic-Exact") === "true",
      conversationFilter: integerHeader(SESSION_EVENT_CONVERSATION_FILTER_HEADER),
    };
  }

  /**
   * Fetch the authoritative newest-sequence semantic result directly. This is
   * the callback-loss recovery path: it reads one compact durable result and
   * never creates a model turn. `latest: "receipt"` aliases `tool_receipt`;
   * turn generation remains scoped retry metadata.
   */
  async getLatestEventResult(
    workspaceId: string,
    sessionId: string,
    options: Omit<SessionEventCompactResultOptions, "resultMode"> = {
      latest: "terminal",
    },
  ): Promise<SessionEventCompactResult | null> {
    return await this.listEventPage(workspaceId, sessionId, {
      ...options,
      resultMode: "compact",
    });
  }

  /** POST a user/control event to the session. Returns the accepted event. */
  async sendEvent(
    workspaceId: string,
    sessionId: string,
    event: ClientSessionEventInput,
  ): Promise<SessionEvent> {
    const path = `${sessionPath(workspaceId, sessionId)}/events`;
    if (event.type !== "user.message") {
      return await this.requestSessionCommand<SessionEvent>("POST", path, event);
    }
    const { body: payload, automatic } = withMessageTimeZone(
      event.payload,
      this.options.messageTimeZone,
    );
    try {
      return await this.requestSessionCommand<SessionEvent>("POST", path, { ...event, payload });
    } catch (error) {
      if (!automatic || !rejectsMessageTimeZoneField(error)) throw error;
      return await this.requestSessionCommand<SessionEvent>("POST", path, {
        ...event,
        payload: withoutMessageTimeZone(payload),
      });
    }
  }

  async sendMessage(
    workspaceId: string,
    sessionId: string,
    message: string | SendMessageInput,
  ): Promise<SessionEvent> {
    const input = typeof message === "string" ? { text: message } : message;
    assertNoMessageTools(input);
    const { clientEventId, ...payload } = input;
    return await this.sendEvent(workspaceId, sessionId, {
      type: "user.message",
      ...(clientEventId !== undefined ? { clientEventId } : {}),
      payload,
    });
  }

  async sendApprovalDecision(
    workspaceId: string,
    sessionId: string,
    decision: {
      approvalId: string;
      decision: "approve" | "reject";
      message?: string;
      /** Answers to the approval's `elicitation` forms; only with `approve`. */
      content?: McpElicitationContent;
      /** The `elicitation.round` this answers; required to approve one. */
      elicitationRound?: number;
      clientEventId?: string;
    },
  ): Promise<SessionEvent> {
    const { clientEventId, ...payload } = decision;
    return await this.sendEvent(workspaceId, sessionId, {
      type: "user.approvalDecision",
      ...(clientEventId !== undefined ? { clientEventId } : {}),
      payload,
    });
  }

  async listHumanInputRequests(
    workspaceId: string,
    sessionId: string,
    options: {
      status?: SessionHumanInputRequest["status"];
    } = {},
  ): Promise<SessionHumanInputRequest[]> {
    const result = await this.requestJson<{
      requests: SessionHumanInputRequest[];
    }>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/human-input-requests`,
      undefined,
      options.status ? { status: options.status } : undefined,
    );
    copyObservedSessionSequence(result, result.requests);
    return result.requests;
  }

  async getHumanInputRequest(
    workspaceId: string,
    sessionId: string,
    requestId: string,
  ): Promise<SessionHumanInputRequest> {
    return await this.requestJson<SessionHumanInputRequest>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/human-input-requests/${requestId}`,
    );
  }

  async submitHumanInputResponse(
    workspaceId: string,
    sessionId: string,
    requestId: string,
    response: SubmitHumanInputResponseRequest,
    options: { clientEventId?: string } = {},
  ): Promise<SessionEvent> {
    return await this.sendEvent(workspaceId, sessionId, {
      type: "user.humanInputResponse",
      ...(options.clientEventId ? { clientEventId: options.clientEventId } : {}),
      payload: { requestId, response },
    });
  }

  /**
   * Live-stream a session's events with automatic reconnect, resume from the
   * last seen sequence, gap backfill, and duplicate suppression. See
   * {@link streamSessionEvents} for the delivery guarantees.
   */
  streamEvents(
    workspaceId: string,
    sessionId: string,
    options: StreamSessionEventsOptions = {},
  ): AsyncGenerator<SessionEvent, void, void> {
    return streamSessionEvents(this.eventStreamTransport(workspaceId, sessionId), options);
  }

  /** The transport `streamEvents` runs on; useful for custom streaming layers. */
  eventStreamTransport(workspaceId: string, sessionId: string): SessionEventStreamTransport {
    return {
      openStream: async (after, signal) =>
        await this.openEventStream(workspaceId, sessionId, {
          after,
          ...(signal ? { signal } : {}),
        }),
      listEvents: async (after, limit) =>
        await this.listEvents(workspaceId, sessionId, { after, limit }),
    };
  }

  /** Open one raw SSE connection (no reconnect). Most callers want `streamEvents`. */
  async openEventStream(
    workspaceId: string,
    sessionId: string,
    options: { after?: number; signal?: AbortSignal } = {},
  ): Promise<ReadableStream<Uint8Array>> {
    const url = this.url(`${sessionPath(workspaceId, sessionId)}/events/stream`, {
      after: String(options.after ?? 0),
    });
    const correlationId = crypto.randomUUID();
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: { ...this.headers(correlationId), Accept: "text/event-stream" },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    assertApiContractResponse(response, this.apiContractStrict);
    if (!response.ok) {
      throw await apiErrorFromResponse(response, {
        method: "GET",
        correlationId,
      });
    }
    if (!response.body) {
      throw new OpenGeniApiError(response.status, "SSE response did not include a readable body");
    }
    return response.body;
  }
}

/** Session visibility, share links, linked work, forks and administrator access. @internal */
class SessionSharingApi extends SessionEventsApi {
  /** Whether this exact authenticated principal may atomically create a private session. */
  async getSessionTenancyCreateCapabilities(
    workspaceId: string,
  ): Promise<SessionTenancyCreateCapabilities> {
    return await this.requestJson<SessionTenancyCreateCapabilities>(
      "GET",
      `/v1/workspaces/${workspaceId}/session-tenancy/capabilities`,
    );
  }

  /**
   * Change an owned session between private and workspace visibility. Leftover
   * records never block it; work in progress needs `stopActiveWork`.
   */
  async updateSessionVisibility(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionVisibilityRequest,
  ): Promise<UpdateSessionVisibilityResponse> {
    return await this.requestJson<UpdateSessionVisibilityResponse>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/visibility`,
      request,
    );
  }

  /**
   * Whether the person can share a chat with a read-only link here, and their
   * live link for it (`link: null` when they haven't shared it).
   */
  async getSessionShareLink(
    workspaceId: string,
    sessionId: string,
  ): Promise<SessionShareLinkState> {
    return await this.requestJson<SessionShareLinkState>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/share-link`,
    );
  }

  /**
   * Share a chat the person started with a read-only link: anyone holding it
   * reads the conversation as it is now (the person's messages and the
   * replies, never tool details or files), without signing in. Calling it
   * again refreshes the same link with the newest messages.
   */
  async createSessionShareLink(workspaceId: string, sessionId: string): Promise<SessionShareLink> {
    return await this.requestJson<SessionShareLink>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/share-link`,
    );
  }

  /** Stop sharing a chat: its link stops working at once. */
  async revokeSessionShareLink(
    workspaceId: string,
    sessionId: string,
  ): Promise<{ revoked: boolean }> {
    return await this.requestJson<{ revoked: boolean }>(
      "DELETE",
      `${sessionPath(workspaceId, sessionId)}/share-link`,
    );
  }

  /**
   * A chat's Linked items (issues, pull requests, threads, records, URLs) with
   * live status where the deployment can read it. `fresh` skips the short
   * status cache.
   */
  async listSessionLinks(
    workspaceId: string,
    sessionId: string,
    options: { fresh?: boolean } = {},
  ): Promise<SessionLinksResponse> {
    return await this.requestJson<SessionLinksResponse>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/links${options.fresh ? "?fresh=true" : ""}`,
    );
  }

  /**
   * A linked pull request's details (files, commits, discussion, checks), read
   * like its Linked status. `fresh` skips the short cache.
   */
  async getSessionPullRequest(
    workspaceId: string,
    sessionId: string,
    linkId: string,
    options: { fresh?: boolean } = {},
  ): Promise<SessionPullRequestResponse> {
    return await this.requestJson<SessionPullRequestResponse>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/links/${encodeURIComponent(linkId)}/pull-request${options.fresh ? "?fresh=true" : ""}`,
    );
  }

  /** Link something to a chat; the same URL again updates its title. */
  async addSessionLink(
    workspaceId: string,
    sessionId: string,
    request: AddSessionLinkRequest,
  ): Promise<SessionLink> {
    return await this.requestJson<SessionLink>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/links`,
      request,
    );
  }

  /** Remove a link from a chat. */
  async removeSessionLink(
    workspaceId: string,
    sessionId: string,
    linkId: string,
  ): Promise<{ removed: boolean }> {
    return await this.requestJson<{ removed: boolean }>(
      "DELETE",
      `${sessionPath(workspaceId, sessionId)}/links/${encodeURIComponent(linkId)}`,
    );
  }

  /** The person's live share links in a workspace, newest first. */
  async listSessionShareLinks(workspaceId: string): Promise<SessionShareLinkList> {
    return await this.requestJson<SessionShareLinkList>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/share-links`,
    );
  }

  /** Read a shared chat by its share id, as anyone holding the link does. */
  async getSharedSession(shareId: string): Promise<SharedSession> {
    return await this.requestJson<SharedSession>(
      "GET",
      `/v1/shared-sessions/${encodeURIComponent(shareId)}`,
    );
  }

  /** Owner-only preview: what changing the audience would stop and what would still refuse it. */
  async previewSessionVisibilityChange(
    workspaceId: string,
    sessionId: string,
    visibility: SessionVisibility,
  ): Promise<SessionVisibilityChangePreview> {
    return await this.requestJson<SessionVisibilityChangePreview>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/visibility/preview?visibility=${encodeURIComponent(visibility)}`,
    );
  }

  /** Create an independent same-workspace fork with explicit destination visibility. */
  async forkSession(
    workspaceId: string,
    sessionId: string,
    request: ForkSessionRequest,
  ): Promise<ForkSessionResponse> {
    return await this.requestJson<ForkSessionResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/forks`,
      request,
    );
  }

  /** This session's admin access, and what the viewer may change about it. */
  async getSessionAdminAccess(workspaceId: string, sessionId: string): Promise<SessionAdminAccess> {
    return await this.requestJson<SessionAdminAccess>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/admin-access`,
    );
  }

  /**
   * Give your own session admin access: its agent can then do what you can
   * manage across the organization. An owner or admin, in the app, when the
   * organization allows it. It lasts one hour unless `durationHours` says
   * otherwise (1 to 720), or null for no time limit; giving it again while it
   * is on sets a new time limit from now.
   */
  async grantSessionAdminAccess(
    workspaceId: string,
    sessionId: string,
    input: GrantSessionAdminAccessRequest = {},
  ): Promise<SessionAdminAccess> {
    return await this.requestJson<SessionAdminAccess>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/admin-access`,
      input,
    );
  }

  /** End this session's admin access. */
  async revokeSessionAdminAccess(
    workspaceId: string,
    sessionId: string,
  ): Promise<SessionAdminAccess> {
    return await this.requestJson<SessionAdminAccess>(
      "DELETE",
      `${sessionPath(workspaceId, sessionId)}/admin-access`,
    );
  }
}

/** Creating, reading, listing and changing sessions. @internal */
class SessionsApi extends SessionSharingApi {
  async createSession(
    workspaceId: string,
    request: CreateSessionRequest,
  ): Promise<CreateSessionResponse> {
    const limited = request.usageLimitMicros !== undefined && request.usageLimitMicros !== null;
    // Only an initial message a person sends carries their time zone.
    const { body: zoned, automatic } =
      request.initialMessage && request.startMode !== "realtime"
        ? withMessageTimeZone(request, this.options.messageTimeZone)
        : { body: withoutMessageTimeZone(request), automatic: false };
    // A limited create spells out the default start mode. Servers that
    // predate usage limits accept only `realtime` there, so they reject the
    // whole request before creating or starting anything, rather than
    // dropping the unknown limit and starting uncapped work.
    const body: CreateSessionRequest =
      limited && zoned.startMode === undefined ? { ...zoned, startMode: "standard" } : zoned;
    const post = async (payload: CreateSessionRequest) =>
      await this.requestJson<CreateSessionResponse>(
        "POST",
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/sessions`,
        payload,
      );
    let created: CreateSessionResponse;
    try {
      try {
        created = await post(body);
      } catch (error) {
        // A relay that predates message time zones refuses the unknown field.
        if (!automatic || !rejectsMessageTimeZoneField(error)) throw error;
        created = await post(withoutMessageTimeZone(body));
      }
    } catch (error) {
      if (
        limited &&
        body.startMode === "standard" &&
        error instanceof OpenGeniApiError &&
        rejectsStartModeField(error)
      ) {
        throw new OpenGeniSessionUsageLimitUnsupportedError(
          "This server does not support task usage limits, so the session was not created. Create it without a usage limit, or upgrade the server.",
          { sessionId: null, cause: error },
        );
      }
      throw error;
    }
    assertSessionUsageLimitEcho(request.usageLimitMicros, created);
    return created;
  }

  /**
   * The task's usage limit and recorded API-equivalent model usage. A child
   * session returns its root's state with `inherited: true`. Servers that
   * predate usage limits return 404.
   */
  async getSessionUsageLimit(
    workspaceId: string,
    sessionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<SessionUsageLimit> {
    return await this.requestJson<SessionUsageLimit>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/usage-limit`,
      undefined,
      {},
      options,
    );
  }

  /**
   * Set (`limitMicros`), lower, raise or clear (`limitMicros: null`) a root
   * task's usage limit with compare-and-set on `expectedVersion`. Person or
   * trusted host only; agents are refused. Changing the limit never resumes
   * paused work. Returns the committed state; 409 on a stale version.
   */
  async setSessionUsageLimit(
    workspaceId: string,
    sessionId: string,
    request: SetSessionUsageLimitRequest,
  ): Promise<SessionUsageLimit> {
    const committed = await this.requestJson<SessionUsageLimit>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/usage-limit`,
      request,
    );
    if (!sessionUsageLimitConfirmed(request, committed)) {
      throw sessionUsageLimitNotConfirmed(sessionId);
    }
    return committed;
  }

  async getNewSessionDraft(
    workspaceId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<NewSessionDraft> {
    return await this.requestJson<NewSessionDraft>(
      "GET",
      `/v1/workspaces/${workspaceId}/new-session-draft`,
      undefined,
      {},
      options,
    );
  }

  async saveNewSessionDraft(
    workspaceId: string,
    request: SaveNewSessionDraftRequest,
  ): Promise<NewSessionDraft> {
    return await this.requestJson<NewSessionDraft>(
      "PUT",
      `/v1/workspaces/${workspaceId}/new-session-draft`,
      request,
    );
  }

  async getSession(
    workspaceId: string,
    sessionId: string,
    options: GetSessionOptions = {},
  ): Promise<Session> {
    const path = sessionPath(workspaceId, sessionId);
    return await this.sharedRead(
      path,
      (signal) => this.requestJson<Session>("GET", path, undefined, {}, { signal }),
      options,
    );
  }

  /** Full operator configuration. Requires sessions:control; not needed to open a chat. */
  async getSessionConfiguration(
    workspaceId: string,
    sessionId: string,
    options: GetSessionOptions = {},
  ): Promise<SessionConfiguration> {
    const path = `${sessionPath(workspaceId, sessionId)}/configuration`;
    return await this.sharedRead(
      path,
      (signal) => this.requestJson<SessionConfiguration>("GET", path, undefined, {}, { signal }),
      options,
    );
  }

  async getToolActionReview(
    workspaceId: string,
    sessionId: string,
    approvalId: string,
  ): Promise<ToolActionReview> {
    return await this.requestJson(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/tool-reviews/${encodeURIComponent(approvalId)}`,
    );
  }

  async getToolReviewDetails(
    workspaceId: string,
    sessionId: string,
    approvalId: string,
    options: { actionDigest: string; path?: string; offset?: number },
  ): Promise<ToolReviewDetailsPage> {
    const query = new URLSearchParams({
      actionDigest: options.actionDigest,
      path: options.path ?? "",
      offset: String(options.offset ?? 0),
    });
    return await this.requestJson(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/tool-reviews/${encodeURIComponent(approvalId)}/details?${query}`,
    );
  }

  /** Exact model-visible prefix captured from the latest provider request. */
  async getSessionModelContext(
    workspaceId: string,
    sessionId: string,
  ): Promise<SessionModelContextResponse> {
    return await this.requestJson<SessionModelContextResponse>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/model-context`,
    );
  }

  /**
   * A cheap summary of one chat for its Details panel: context usage,
   * connectors needing reconnect, instruction layers and Knowledge scopes.
   */
  async getSessionDetails(workspaceId: string, sessionId: string): Promise<SessionDetailsResponse> {
    return await this.requestJson<SessionDetailsResponse>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/details`,
    );
  }

  async updateSession(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>("PATCH", sessionPath(workspaceId, sessionId), request);
  }

  /** Replace the durable tool policy or explicitly adopt workspace defaults. */
  async updateSessionToolPolicy(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionToolPolicyRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/tool-policy`,
      request,
    );
  }

  /**
   * Tell the chat that the person finished setup from the capability card the
   * agent posted (connect, add credentials, enable) so the agent continues the
   * request that needed it. Call it after setup is verified, never on failure
   * or cancel. Safe to repeat: the server wakes the agent at most once per
   * card, and not at all once the person has written since the card or while
   * the capability is not yet usable in this chat (`not_needed` with a reason).
   */
  async continueAfterCapabilitySetup(
    workspaceId: string,
    sessionId: string,
    request: ContinueAfterCapabilitySetupRequest,
  ): Promise<ContinueAfterCapabilitySetupResponse> {
    return await this.requestJson<ContinueAfterCapabilitySetupResponse>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/capability-continuations`,
      request,
    );
  }

  /**
   * Replace the session's agent configuration (capabilities, identity,
   * instructions alias, renderer). Omitted fields keep their current values.
   * Uses the tool-policy version (409 when stale) and applies from the next
   * turn. A legacy session converts from its current effective state.
   */
  async updateSessionAgent(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionAgentRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/agent`,
      request,
    );
  }

  /**
   * Replace every Skill the session carries itself (an empty list removes
   * them). Uses the tool-policy version (409 when stale) and applies from the
   * next turn; a running turn keeps the Skills it started with.
   */
  async updateSessionSkills(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionSkillsRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/skills`,
      request,
    );
  }

  /**
   * Remove attached repositories from a session and its child sessions. The
   * agent loses Git and GitHub access to them on its next call, and the next
   * turn removes their folders from the sandbox. Only a person or an API
   * caller can remove repositories.
   */
  async removeSessionResources(
    workspaceId: string,
    sessionId: string,
    request: RemoveSessionResourcesRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "POST",
      `${sessionPath(workspaceId, sessionId)}/resources/remove`,
      request,
    );
  }

  /**
   * Replace one attached MCP server's approval policy. The change is captured
   * by the next claimed attempt; already-claimed work keeps its immutable
   * policy snapshot.
   */
  async updateSessionMcpApprovalPolicy(
    workspaceId: string,
    sessionId: string,
    serverId: string,
    request: UpdateSessionMcpApprovalPolicyRequest,
  ): Promise<UpdateSessionMcpApprovalPolicyResponse> {
    return await this.requestJson<UpdateSessionMcpApprovalPolicyResponse>(
      "PATCH",
      `${sessionPath(workspaceId, sessionId)}/mcp-servers/${encodeURIComponent(serverId)}/approval-policy`,
      request,
    );
  }

  /** Search durable visible user/assistant text, including unloaded history.
   * Pages may be empty with hasMore=true. Never fall back to title search on
   * older servers. Use listEventPage before/after the returned sequence for context.
   */
  async searchSessionMessages(
    workspaceId: string,
    request: SessionMessageSearchRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<SessionMessageSearchResponse> {
    return this.requestJson<SessionMessageSearchResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/session-message-search`,
      undefined,
      {
        query: request.query,
        ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
        ...(request.groupBy !== undefined ? { groupBy: request.groupBy } : {}),
        ...(request.order !== undefined ? { order: request.order } : {}),
        ...(request.recentSessions !== undefined
          ? { recentSessions: String(request.recentSessions) }
          : {}),
        ...(request.archiveStatus !== undefined ? { archiveStatus: request.archiveStatus } : {}),
        ...(request.limit !== undefined ? { limit: String(request.limit) } : {}),
        ...(request.cursor !== undefined ? { cursor: request.cursor } : {}),
      },
      options,
    );
  }

  /** Read one selected search result's complete visible text when <=12,000
   * UTF-16 units. Stale, duplicate or non-message references fail with 404.
   * The response never includes audit payload fields such as modelContext.
   */
  async getSessionMessagePreview(
    workspaceId: string,
    sessionId: string,
    reference: SessionMessagePreviewReference,
    options: OpenGeniRequestOptions = {},
  ): Promise<SessionMessagePreview> {
    return this.requestJson<SessionMessagePreview>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/events/${encodeURIComponent(reference.eventId)}/message-preview`,
      undefined,
      { sequence: String(reference.sequence) },
      options,
    );
  }

  async listSessions(
    workspaceId: string,
    options: {
      originSiteId?: string;
      limit?: number;
      parentSessionId?: string | null;
      search?: string;
      /** Only sessions carrying this exact opaque end-user label. */
      scopeSubjectId?: SessionScopeSubjectId;
    } = {},
  ): Promise<Session[]> {
    // Search and Site filtering use the pin-aware page endpoint. An older API silently
    // ignores unknown query parameters on the historical array endpoint, which
    // would turn a search into a plausible-looking unfiltered result. Route
    // these calls through listSessionPage so its rolling-version shape check can
    // fail explicitly on an older server; retain the array endpoint for every
    // pre-existing call shape.
    if (options.search?.trim() || options.originSiteId) {
      const page = await this.listSessionPage(workspaceId, options);
      return [...page.pinned, ...page.sessions];
    }
    return await this.requestJson<Session[]>(
      "GET",
      `/v1/workspaces/${workspaceId}/sessions`,
      undefined,
      sessionListQuery(options),
    );
  }

  /** Pin-aware ordinary-session page with a stable keyset cursor. */
  async listSessionPage(
    workspaceId: string,
    options: SessionListPageOptions = {},
  ): Promise<SessionListResponse> {
    const response = await this.requestSessionPage(
      `/v1/workspaces/${workspaceId}/sessions`,
      options,
    );
    if ("projection" in response) throw unsupportedSessionPage("full session details");
    return response;
  }

  /** Compact rail records; safely projects full pages from older APIs. */
  async listSessionSummaryPage(
    workspaceId: string,
    options: SessionListPageOptions = {},
  ): Promise<SessionListEntryResponse> {
    const response = await this.requestSessionPage(
      `/v1/workspaces/${workspaceId}/sessions`,
      options,
      true,
    );
    if ("projection" in response) return response;
    const { sessionListEntry } = await import("./session-list-entries");
    return {
      ...response,
      projection: "summary",
      pinned: response.pinned.map(sessionListEntry),
      sessions: response.sessions.map(sessionListEntry),
    };
  }

  private async requestSessionPage(
    path: string,
    options: SessionListPageOptions,
    summary = false,
  ): Promise<SessionListResponse | SessionListEntryResponse> {
    const search = options.search?.trim();
    if (options.sessionIds !== undefined && options.sessionIds.length === 0) {
      // An empty selection matches nothing; the server requires at least one id.
      const empty = {
        pinned: [],
        sessions: [],
        nextCursor: null,
        sessionIdsApplied: true as const,
      };
      return summary ? { ...empty, projection: "summary" } : empty;
    }
    let result: SessionListResponse | SessionListEntryResponse | Session[];
    try {
      const query: Record<string, string> = {
        view: "page",
        ...sessionListQuery(options),
      };
      if (summary) query.projection = "summary";
      if (options.cursor !== undefined) query.cursor = options.cursor;
      if (search) query.search = search;
      if (options.channelId !== undefined) query.channelId = options.channelId ?? "null";
      if (options.createdBy) {
        if (options.createdBy.kind) query.createdByKind = options.createdBy.kind;
        query.createdBySubjectId = options.createdBy.subjectId;
      }
      for (const key of SESSION_PAGE_STRING_QUERY_KEYS) {
        const value = options[key];
        if (value) query[key] = value;
      }
      if (options.pinsOnly) query.pinsOnly = "true";
      if (options.includeTotals) query.includeTotals = "true";
      if (options.needsYouOnly) query.needsYouOnly = "true";
      if (options.contentArchivedOnly) query.contentArchivedOnly = "true";
      if (options.mineOnly) query.mineOnly = "true";
      if (options.includePinned === false) query.includePinned = "false";
      if (options.archivedOnly) query.archivedOnly = "true";
      if (options.sessionIds !== undefined) {
        // An empty selection is answered locally below: it matches nothing.
        query.sessionIds = options.sessionIds.join(",");
      }
      if (options.siteConversations) query.siteConversations = options.siteConversations;
      result = await this.requestJson<SessionListResponse | SessionListEntryResponse | Session[]>(
        "GET",
        path,
        undefined,
        query,
        { signal: options.signal },
      );
    } catch (error) {
      if (error instanceof OpenGeniApiError && error.status === 410) {
        throw new OpenGeniSessionListCursorError(error.status, error.body, {
          ...(error.code ? { code: error.code } : {}),
          retryable: error.retryable,
          ...(error.correlationId ? { correlationId: error.correlationId } : {}),
          outcomeUnknown: error.outcomeUnknown,
          displayMessage: "The session list changed — refresh and try again.",
        });
      }
      throw error;
    }
    const response = result;
    const legacy = Array.isArray(response);
    const filtered = hasSessionPageFilters(options);
    if (
      (options.sortBy !== undefined && (legacy || response.sortBy !== options.sortBy)) ||
      (options.archiveStatus !== undefined &&
        (legacy || response.archiveStatus !== options.archiveStatus))
    ) {
      throw unsupportedSessionPage("the requested session sorting/archive filter");
    }
    if (legacy) {
      // Rolling/same-major compatibility: an older API ignores `view=page` and
      // returns the historical array. That is an honest one-page projection;
      // never pretend it honored a cursor supplied directly by a caller.
      // Older APIs ignore unknown query parameters. Treating their unfiltered
      // array as a successful search would be worse than an explicit rolling-
      // upgrade error (and client-side filtering cannot recover matches beyond
      // the old endpoint's bounded first page).
      const unsupported = options.includeTotals
        ? "complete session totals"
        : options.cursor
          ? "stable session-page cursors"
          : search
            ? "session search"
            : options.pinsOnly
              ? "pins-only session lists"
              : options.archivedOnly
                ? "archived session lists"
                : filtered
                  ? "filtered session lists"
                  : null;
      if (unsupported) throw unsupportedSessionPage(unsupported);
      return { pinned: [], sessions: response, nextCursor: null };
    }
    if (options.includeTotals && response.totals === undefined)
      throw unsupportedSessionPage("complete session totals");
    if (options.needsYouOnly && response.needsYouOnly !== true)
      throw unsupportedSessionPage("attention session filtering");
    if (options.contentArchivedOnly && response.contentArchivedOnly !== true)
      throw unsupportedSessionPage("read-only session filtering");
    if (options.mineOnly && response.mineOnly !== true)
      throw unsupportedSessionPage("your-sessions filtering");
    if (options.sessionIds !== undefined && response.sessionIdsApplied !== true)
      throw unsupportedSessionPage("session id filtering");
    if (filtered && response.filtersApplied !== true) {
      throw unsupportedSessionPage("filtered session lists");
    }
    if (
      options.scheduledTaskId !== undefined &&
      response.scheduledTaskId !== options.scheduledTaskId
    )
      throw unsupportedSessionPage("automation-filtered session lists");
    if (
      options.originSiteId &&
      (!response.originSiteId ||
        (options.originSiteId !== "current" && response.originSiteId !== options.originSiteId))
    ) {
      throw unsupportedSessionPage("app-filtered session lists");
    }
    if (
      options.siteAccessId &&
      (!response.siteAccessId ||
        (options.siteAccessId !== "current" && options.siteAccessId !== response.siteAccessId))
    )
      throw unsupportedSessionPage("app access-filtered session lists");
    return response;
  }

  /** Compact, bounded workspace agent hierarchy page. */
  async listAgentTopology(
    workspaceId: string,
    options: {
      limit?: number;
      parentSessionId?: string | null;
      rootSessionId?: string;
      cursor?: string;
      query?: string;
      /** @deprecated use query. */
      search?: string;
      statuses?: SessionStatus[];
      activeOnly?: boolean;
      recentHours?: number;
      subject?: {
        namespace: string;
        type: WorkClaimSubjectType;
        canonicalKey: string;
      };
      claimLimit?: number;
    } = {},
  ): Promise<AgentTopologyPageResponse> {
    const query = options.query?.trim() || options.search?.trim();
    if (query && options.subject) {
      throw new TypeError("listAgentTopology query cannot be combined with an exact subject");
    }
    const params = sessionListQuery(options);
    if (options.rootSessionId) params.rootSessionId = options.rootSessionId;
    if (options.cursor) params.cursor = options.cursor;
    if (query) params.query = query;
    if (options.statuses?.length) params.statuses = options.statuses.join(",");
    if (options.activeOnly !== undefined) params.activeOnly = options.activeOnly ? "true" : "false";
    if (options.recentHours !== undefined) params.recentHours = String(options.recentHours);
    if (options.subject) {
      params.subjectNamespace = options.subject.namespace;
      params.subjectType = options.subject.type;
      params.subjectKey = options.subject.canonicalKey;
    }
    if (options.claimLimit !== undefined) params.claimLimit = String(options.claimLimit);
    return await this.requestJson<AgentTopologyPageResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/agent-topology`,
      undefined,
      params,
    );
  }

  /** Set this authenticated member's personal workspace pin for a session. */
  async updateSessionPin(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionPinRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/pin`,
      request,
    );
  }

  /** Set this authenticated member's explicit read/actively-working state. */
  async updateSessionAttention(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionAttentionRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/attention`,
      request,
    );
  }

  /**
   * Archive this authenticated member's root chat, or restore it (at any
   * time; stored content comes back in the background). Archiving refuses
   * while a sub-chat is in use unless `confirmActiveSubChats` lists it.
   */
  async updateSessionArchive(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionArchiveRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/archive`,
      request,
    );
  }

  /**
   * Keep a session out of the idle-session archive (or allow archiving again).
   * Fails with 409 SESSION_ARCHIVED_READ_ONLY once the session is archived.
   */
  async updateSessionRetention(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionRetentionRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/retention`,
      request,
    );
  }

  /**
   * Turn a chat's unattended mode on or off ("work without me"). Applies from
   * the next turn and is an explicit choice: a person's later message does not
   * change it. Fails with 409 SESSION_ARCHIVED_READ_ONLY once archived.
   */
  async updateSessionUnattended(
    workspaceId: string,
    sessionId: string,
    request: UpdateSessionUnattendedRequest,
  ): Promise<Session> {
    return await this.requestJson<Session>(
      "PUT",
      `${sessionPath(workspaceId, sessionId)}/unattended`,
      request,
    );
  }

  /** Permanently delete one quiescent root session and its full descendant tree. */
  async deleteSession(
    workspaceId: string,
    sessionId: string,
  ): Promise<{ deletedSessionCount: number }> {
    return await this.requestJson<{ deletedSessionCount: number }>(
      "DELETE",
      sessionPath(workspaceId, sessionId),
    );
  }

  async getSessionLineage(
    workspaceId: string,
    sessionId: string,
    options: GetSessionLineageOptions = {},
  ): Promise<SessionLineageResponse> {
    const path = `${sessionPath(workspaceId, sessionId)}/lineage`;
    return await this.sharedRead(
      path,
      (signal) => this.requestJson<SessionLineageResponse>("GET", path, undefined, {}, { signal }),
      options,
    );
  }
}

/** Data, files, SQL, server runs and webhooks of a published app. @internal */
class SiteDataApi extends SessionsApi {
  /** A Site's data collections, usage and limits. Needs a manager of the Site. */
  async getSiteData(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteDataDescribeResponse> {
    return await this.requestJson<SiteDataDescribeResponse>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/data`,
      undefined,
      undefined,
      options,
    );
  }

  /** An App's data syncs with their last run. Needs a manager of the App. */
  async listAppSyncs(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppSyncListResponse> {
    return await this.requestJson<AppSyncListResponse>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/syncs`,
      undefined,
      undefined,
      options,
    );
  }

  /**
   * Create a data sync: call a connected tool on a schedule or event, keep
   * chosen fields and upsert them by key into a collection. No model runs.
   * The caller owns it; a shared sync runs on their connection.
   */
  async createAppSync(
    workspaceId: string,
    siteId: string,
    request: AppSyncCreateRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppSync> {
    return await this.requestJson<AppSync>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/syncs`,
      request,
      undefined,
      options,
    );
  }

  /** Change a data sync; only the given fields change and the caller becomes its owner. */
  async updateAppSync(
    workspaceId: string,
    siteId: string,
    syncId: string,
    request: AppSyncUpdateRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppSync> {
    return await this.requestJson<AppSync>(
      "PATCH",
      `${siteDataPath(workspaceId, siteId)}/syncs/${encodeURIComponent(syncId)}`,
      request,
      undefined,
      options,
    );
  }

  /** Delete a data sync. Records it wrote stay. */
  async deleteAppSync(
    workspaceId: string,
    siteId: string,
    syncId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ deleted: string }> {
    return await this.requestJson<{ deleted: string }>(
      "DELETE",
      `${siteDataPath(workspaceId, siteId)}/syncs/${encodeURIComponent(syncId)}`,
      undefined,
      undefined,
      options,
    );
  }

  /** Run a data sync now and wait for its result. */
  async runAppSync(
    workspaceId: string,
    siteId: string,
    syncId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppSyncRunResponse> {
    return await this.requestJson<AppSyncRunResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/syncs/${encodeURIComponent(syncId)}/run`,
      undefined,
      undefined,
      options,
    );
  }

  /**
   * Opt the caller in to (or out of) a personal data sync. `account` picks
   * which of their accounts of the sync's connector it runs on (an id from
   * `getAppSyncOptInReview`). Without it an earlier choice is kept, else
   * their first own account is used, and `accounts` lists them when several.
   */
  async setAppSyncOptIn(
    workspaceId: string,
    siteId: string,
    syncId: string,
    optedIn: boolean,
    options: { signal?: AbortSignal; account?: string } = {},
  ): Promise<AppSyncSubscriptionResponse> {
    const { account, ...requestOptions } = options;
    return await this.requestJson<AppSyncSubscriptionResponse>(
      optedIn ? "PUT" : "DELETE",
      `${siteDataPath(workspaceId, siteId)}/syncs/${encodeURIComponent(syncId)}/subscription`,
      optedIn && account ? { account } : undefined,
      undefined,
      requestOptions,
    );
  }

  /**
   * What the caller confirms before opting in to a personal data sync: the
   * tool and connector, their accounts of it, and the collection it fills.
   */
  async getAppSyncOptInReview(
    workspaceId: string,
    siteId: string,
    syncId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppSyncOptInReview> {
    return await this.requestJson<AppSyncOptInReview>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/syncs/${encodeURIComponent(syncId)}/opt-in`,
      undefined,
      undefined,
      options,
    );
  }

  /** Each data sync's last run as the caller sees it (what the App's page reads). */
  async getAppSyncStatus(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppSyncStatusResponse> {
    return await this.requestJson<AppSyncStatusResponse>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/data/syncs`,
      undefined,
      undefined,
      options,
    );
  }

  /** Whether the app's current version has server code, and today's runs and errors. Needs a manager of the app. */
  async getAppServerStatus(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppServerStatus> {
    return await this.requestJson<AppServerStatus>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/server/status`,
      undefined,
      undefined,
      options,
    );
  }

  /** Recent runs of the app's server code, newest first. Needs a manager of the app. */
  async listAppServerRuns(
    workspaceId: string,
    siteId: string,
    query: { limit?: number; status?: "ok" | "error"; before?: string } = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<{ runs: AppServerRun[] }> {
    const params = new URLSearchParams();
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    if (query.status) params.set("status", query.status);
    if (query.before) params.set("before", query.before);
    const search = params.toString();
    return await this.requestJson<{ runs: AppServerRun[] }>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/server/runs${search ? `?${search}` : ""}`,
      undefined,
      undefined,
      options,
    );
  }

  /** The app's inbound webhooks, with their addresses. Needs a manager of the app. */
  async listAppWebhooks(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppWebhookListResponse> {
    return await this.requestJson<AppWebhookListResponse>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/webhooks`,
      undefined,
      undefined,
      options,
    );
  }

  /** Create an inbound webhook; the response carries its secret, shown once. */
  async createAppWebhook(
    workspaceId: string,
    siteId: string,
    request: AppWebhookCreateRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppWebhookSaveResponse> {
    return await this.requestJson<AppWebhookSaveResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/webhooks`,
      request,
      undefined,
      options,
    );
  }

  /** Change a webhook; `rotateSecret: true` returns a new secret, shown once. */
  async updateAppWebhook(
    workspaceId: string,
    siteId: string,
    webhookId: string,
    request: AppWebhookUpdateRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppWebhookSaveResponse> {
    return await this.requestJson<AppWebhookSaveResponse>(
      "PATCH",
      `${siteDataPath(workspaceId, siteId)}/webhooks/${encodeURIComponent(webhookId)}`,
      request,
      undefined,
      options,
    );
  }

  /** Delete a webhook; its address stops accepting deliveries. */
  async deleteAppWebhook(
    workspaceId: string,
    siteId: string,
    webhookId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ deleted: boolean }> {
    return await this.requestJson<{ deleted: boolean }>(
      "DELETE",
      `${siteDataPath(workspaceId, siteId)}/webhooks/${encodeURIComponent(webhookId)}`,
      undefined,
      undefined,
      options,
    );
  }

  /** Send a notification from the app as the caller (what `site.notify` does from its page). */
  async notifyFromApp(
    workspaceId: string,
    siteId: string,
    request: AppNotifyRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppNotifyResponse> {
    return await this.requestJson<AppNotifyResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/notify`,
      request,
      undefined,
      options,
    );
  }

  /** Create or change a Site Data collection. Needs a manager of the Site. */
  async defineSiteDataCollection(
    workspaceId: string,
    siteId: string,
    name: string,
    request: SiteDataCollectionDefinitionRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteDataCollectionResponse> {
    return await this.requestJson<SiteDataCollectionResponse>(
      "PUT",
      `${siteDataPath(workspaceId, siteId)}/data/collections/${encodeURIComponent(name)}`,
      request,
      undefined,
      options,
    );
  }

  /** Delete a collection and all of its records. */
  async deleteSiteDataCollection(
    workspaceId: string,
    siteId: string,
    name: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ deletedRecords: number }> {
    return await this.requestJson<{ deletedRecords: number }>(
      "DELETE",
      `${siteDataPath(workspaceId, siteId)}/data/collections/${encodeURIComponent(name)}`,
      undefined,
      { confirm: "true" },
      options,
    );
  }

  /** Remove every record from a collection and keep its definition. */
  async resetSiteDataCollection(
    workspaceId: string,
    siteId: string,
    name: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ deletedRecords: number }> {
    return await this.requestJson<{ deletedRecords: number }>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/data/collections/${encodeURIComponent(name)}/reset`,
      { confirm: true },
      undefined,
      options,
    );
  }

  /** Query records with the caller's access to the collection. */
  async querySiteData(
    workspaceId: string,
    siteId: string,
    request: SiteDataQueryRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteDataQueryResponse> {
    return await this.requestJson<SiteDataQueryResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/data/query`,
      request,
      undefined,
      options,
    );
  }

  /** Apply up to 100 record operations together or not at all. */
  async writeSiteData(
    workspaceId: string,
    siteId: string,
    request: SiteDataWriteRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteDataWriteResponse> {
    return await this.requestJson<SiteDataWriteResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/data/write`,
      request,
      undefined,
      options,
    );
  }

  /** Import JSON or CSV records into a collection. */
  async importSiteData(
    workspaceId: string,
    siteId: string,
    name: string,
    request: SiteDataImportRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteDataImportResponse> {
    return await this.requestJson<SiteDataImportResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/data/collections/${encodeURIComponent(name)}/import`,
      request,
      undefined,
      options,
    );
  }

  /** Export a collection as JSON or CSV text (bounded; check `truncated`). */
  async exportSiteData(
    workspaceId: string,
    siteId: string,
    name: string,
    options: { format?: "json" | "csv"; signal?: AbortSignal } = {},
  ): Promise<{ content: string; contentType: string; truncated: boolean }> {
    const format = options.format ?? "json";
    const response = await this.requestResponse(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/data/collections/${encodeURIComponent(name)}/export`,
      { format },
      {
        ...options,
        accept: format === "csv" ? "text/csv" : "application/json",
      },
    );
    return {
      content: await response.text(),
      contentType: response.headers.get("content-type") ?? "",
      truncated: response.headers.get("x-opengeni-export-truncated") === "true",
    };
  }

  /** Files stored with a Site that the caller may see. */
  async listSiteDataFiles(
    workspaceId: string,
    siteId: string,
    options: { limit?: number; cursor?: string; signal?: AbortSignal } = {},
  ): Promise<SiteDataFileListResponse> {
    return await this.requestJson<SiteDataFileListResponse>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/files`,
      undefined,
      {
        ...(options.limit === undefined ? {} : { limit: String(options.limit) }),
        ...(options.cursor ? { cursor: options.cursor } : {}),
      },
      options,
    );
  }

  /** A short-lived download URL for one Site file. */
  async getSiteDataFileUrl(
    workspaceId: string,
    siteId: string,
    fileId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteDataFileUrlResponse> {
    return await this.requestJson<SiteDataFileUrlResponse>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/files/${encodeURIComponent(fileId)}`,
      undefined,
      undefined,
      options,
    );
  }

  async deleteSiteDataFile(
    workspaceId: string,
    siteId: string,
    fileId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ deleted: { id: string } }> {
    return await this.requestJson<{ deleted: { id: string } }>(
      "DELETE",
      `${siteDataPath(workspaceId, siteId)}/files/${encodeURIComponent(fileId)}`,
      undefined,
      undefined,
      options,
    );
  }

  /**
   * A Site's SQL database (optional Cloudflare storage): availability, whether
   * it is on, migrations, named queries, usage and limits. Needs a manager.
   */
  async getSiteSql(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlDescribeResponse> {
    return await this.requestJson<SiteSqlDescribeResponse>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/sql`,
      undefined,
      undefined,
      options,
    );
  }

  /** Turn a Site's SQL database on or off; turning it off keeps its data. */
  async updateSiteSqlSettings(
    workspaceId: string,
    siteId: string,
    request: SiteSqlSettingsRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlDescribeResponse> {
    return await this.requestJson<SiteSqlDescribeResponse>(
      "PUT",
      `${siteDataPath(workspaceId, siteId)}/sql/settings`,
      request,
      undefined,
      options,
    );
  }

  /** Add a named schema migration to a Site's SQL database. */
  async migrateSiteSql(
    workspaceId: string,
    siteId: string,
    request: SiteSqlMigrationRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlMigrateResponse> {
    return await this.requestJson<SiteSqlMigrateResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/sql/migrations`,
      request,
      undefined,
      options,
    );
  }

  /** Create or replace a named query Site pages run with site.sql.run. */
  async defineSiteSqlQuery(
    workspaceId: string,
    siteId: string,
    name: string,
    request: SiteSqlQueryDefinitionRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlQueryResponse> {
    return await this.requestJson<SiteSqlQueryResponse>(
      "PUT",
      `${siteDataPath(workspaceId, siteId)}/sql/queries/${encodeURIComponent(name)}`,
      request,
      undefined,
      options,
    );
  }

  async deleteSiteSqlQuery(
    workspaceId: string,
    siteId: string,
    name: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ deleted: boolean }> {
    return await this.requestJson<{ deleted: boolean }>(
      "DELETE",
      `${siteDataPath(workspaceId, siteId)}/sql/queries/${encodeURIComponent(name)}`,
      undefined,
      undefined,
      options,
    );
  }

  /** Run a named query with the caller's access (its audience decides who may). */
  async runSiteSqlQuery(
    workspaceId: string,
    siteId: string,
    name: string,
    request: SiteSqlRunRequest = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlRunResponse> {
    return await this.requestJson<SiteSqlRunResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/sql/queries/${encodeURIComponent(name)}`,
      request,
      undefined,
      options,
    );
  }

  /** Run one read-only statement on a Site's SQL database. Needs a manager. */
  async querySiteSql(
    workspaceId: string,
    siteId: string,
    request: SiteSqlStatementRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlRunResponse> {
    return await this.requestJson<SiteSqlRunResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/sql/query`,
      request,
      undefined,
      options,
    );
  }

  /** Run one data-changing statement on a Site's SQL database. Needs a manager. */
  async executeSiteSql(
    workspaceId: string,
    siteId: string,
    request: SiteSqlStatementRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlRunResponse> {
    return await this.requestJson<SiteSqlRunResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/sql/execute`,
      request,
      undefined,
      options,
    );
  }

  /** Tables, columns, row counts and applied migrations of a Site's SQL database. */
  async inspectSiteSql(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlInspectResponse> {
    return await this.requestJson<SiteSqlInspectResponse>(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/sql/inspect`,
      undefined,
      undefined,
      options,
    );
  }

  /**
   * Export a Site's SQL database as SQL, CSV (one table) or JSON. One call
   * returns at most `maxBytes` (16 MiB at most); when `nextCursor` is set,
   * call again with it as `cursor` and append the pieces in order.
   */
  async exportSiteSql(
    workspaceId: string,
    siteId: string,
    options: {
      format?: SiteSqlExportFormat;
      table?: string;
      cursor?: string;
      maxBytes?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{
    content: string;
    contentType: string;
    truncated: boolean;
    nextCursor: string | null;
  }> {
    const format = options.format ?? "sql";
    const response = await this.requestResponse(
      "GET",
      `${siteDataPath(workspaceId, siteId)}/sql/export`,
      {
        format,
        ...(options.table ? { table: options.table } : {}),
        ...(options.cursor ? { cursor: options.cursor } : {}),
        ...(options.maxBytes !== undefined ? { maxBytes: String(options.maxBytes) } : {}),
      },
      { ...options, accept: format === "json" ? "application/json" : "*/*" },
    );
    return {
      content: await response.text(),
      contentType: response.headers.get("content-type") ?? "",
      truncated: response.headers.get("x-opengeni-export-truncated") === "true",
      nextCursor: response.headers.get("x-opengeni-export-next-cursor") || null,
    };
  }

  /** Import SQL statements, CSV or JSON rows into a Site's SQL database. */
  async importSiteSql(
    workspaceId: string,
    siteId: string,
    request: SiteSqlImportRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlImportResponse> {
    return await this.requestJson<SiteSqlImportResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/sql/import`,
      request,
      undefined,
      options,
    );
  }

  /** Empty a Site's SQL database, keeping (rebuilding) or dropping its schema. */
  async resetSiteSql(
    workspaceId: string,
    siteId: string,
    request: { schema?: "keep" | "drop" } = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteSqlResetResponse> {
    return await this.requestJson<SiteSqlResetResponse>(
      "POST",
      `${siteDataPath(workspaceId, siteId)}/sql/reset`,
      { confirm: true, ...request },
      undefined,
      options,
    );
  }
}

/** Published sites: viewers, publication, limits and abuse reports. @internal */
class SitesApi extends SiteDataApi {
  /**
   * The signed-in person's app sidebar badges: each app with badge rules they
   * can see, with its count, its changed-since-opened dot and their mute.
   * Counts cover only records the person can read. Needs `artifacts:read`;
   * servers without app badges answer 404.
   */
  async listAppBadges(workspaceId: string): Promise<AppBadgesResponse> {
    return this.requestJson("GET", `/v1/workspaces/${encodeURIComponent(workspaceId)}/app-badges`);
  }

  /**
   * Record that this person opened a Site, which lists it in their sidebar.
   * Opening is not activity, so it does not move the row. Personal; needs
   * `artifacts:read`.
   */
  async recordSiteOpened(workspaceId: string, siteId: string): Promise<SiteOpenedResponse> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(siteId)}/opened`,
    );
  }
  /**
   * Pin or archive a Site row in this person's own sidebar. Personal like a
   * session pin; archive never unpublishes the Site. Opening the Site again
   * restores an archived row. Needs `artifacts:read`.
   */
  async updateSiteSidebarState(
    workspaceId: string,
    siteId: string,
    request: UpdateSiteSidebarStateRequest,
  ): Promise<SiteSidebarStateResponse> {
    return this.requestJson(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(siteId)}/sidebar`,
      request,
    );
  }

  /**
   * Move a Site's sidebar row from one project to another (null is Default),
   * like moving a chat: its conversations in that project move with it, and the
   * Site itself moves for everyone when the row is its own project's. Needs
   * `sessions:control`; the Site stays published and in Artifacts.
   */
  async updateSiteProject(
    workspaceId: string,
    siteId: string,
    request: UpdateSiteProjectRequest,
  ): Promise<SiteProjectResponse> {
    return this.requestJson(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(siteId)}/channel`,
      request,
    );
  }

  /** Console/owner-authorized agent only. Never available through the Site frame bridge. */
  async listSiteSessionAccess(
    workspaceId: string,
    siteId: string,
  ): Promise<{ sessionIds: string[] }> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(siteId)}/session-access`,
    );
  }

  async setSiteSessionAccess(
    workspaceId: string,
    siteId: string,
    sessionId: string,
    allowed: boolean,
  ): Promise<{ siteId: string; sessionId: string; allowed: boolean }> {
    return this.requestJson(
      allowed ? "PUT" : "DELETE",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(siteId)}/session-access/${encodeURIComponent(sessionId)}`,
    );
  }

  /**
   * A Site's web publication: hostname, access, embedded agent, limits,
   * status and moderation. 404 `site_not_published` when the Site was never
   * published; 404 `sites_publishing_disabled` when the deployment has no
   * Sites domain.
   */
  async getSitePublication(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SitePublication> {
    return await this.requestJson<SitePublication>(
      "GET",
      sitePublicationPath(workspaceId, siteId),
      undefined,
      undefined,
      options,
    );
  }

  /**
   * Where a Site is published: its primary public URL, hostname and status.
   * Anyone who can open the Site reads it; the publication's settings need
   * `getSitePublication`. 404 `site_not_published` when the Site was never
   * published; 404 `sites_publishing_disabled` when the deployment has no
   * Sites domain.
   */
  async getSitePublicationLink(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SitePublicationLink> {
    return await this.requestJson<SitePublicationLink>(
      "GET",
      `${sitePublicationPath(workspaceId, siteId)}/link`,
      undefined,
      undefined,
      options,
    );
  }

  /**
   * Publish a Site on its own hostname or change its publication. Omitted
   * fields keep their current values. 409 `site_hostname_taken` when the
   * label belongs to another Site; 403 when the Site is Only me or the
   * caller cannot manage it.
   */
  async updateSitePublication(
    workspaceId: string,
    siteId: string,
    request: UpsertSitePublicationRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SitePublication> {
    return await this.requestJson<SitePublication>(
      "PUT",
      sitePublicationPath(workspaceId, siteId),
      request,
      undefined,
      options,
    );
  }

  /** Stop serving a published Site. Its hostname stays held for the workspace. */
  async unpublishSite(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SitePublication> {
    return await this.requestJson<SitePublication>(
      "DELETE",
      sitePublicationPath(workspaceId, siteId),
      undefined,
      undefined,
      options,
    );
  }

  /**
   * Apply a readiness warning's one-click fix (`publication.warnings[].fix`):
   * a Site Data collection's guest access or a Site SQL query's audience.
   * Answers the publication with fresh warnings. 404
   * `site_fix_target_missing` when the collection or query no longer exists.
   */
  async applySitePublicationFix(
    workspaceId: string,
    siteId: string,
    fix: SitePublishWarningFix,
    options: { signal?: AbortSignal } = {},
  ): Promise<SitePublication> {
    return await this.requestJson<SitePublication>(
      "POST",
      `${sitePublicationPath(workspaceId, siteId)}/fixes`,
      fix,
      undefined,
      options,
    );
  }

  /**
   * This month's Site platform usage of the workspace (gateway requests,
   * Site SQL rows read and written, Site SQL and Site Data storage) against
   * its monthly allowance, with the billing mode and the Opengeni-wide
   * brake state.
   */
  async getSitePlatformUsage(
    workspaceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SitePlatformUsage> {
    return await this.requestJson<SitePlatformUsage>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/site-platform-usage`,
      undefined,
      undefined,
      options,
    );
  }

  /** Whether a hostname label is valid and free for a Site in this workspace. */
  async checkSiteHostname(
    workspaceId: string,
    label: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteHostnameAvailability> {
    return await this.requestJson<SiteHostnameAvailability>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/site-hostnames/${encodeURIComponent(label)}`,
      undefined,
      undefined,
      options,
    );
  }

  /** Take a published Site down at once; visitors see a takedown notice. */
  async takeDownSite(
    workspaceId: string,
    siteId: string,
    request: SiteTakedownRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SitePublication> {
    return await this.requestJson<SitePublication>(
      "POST",
      `${sitePublicationPath(workspaceId, siteId)}/takedown`,
      request,
      undefined,
      options,
    );
  }

  /** Serve a Site that was taken down again. */
  async restoreSite(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SitePublication> {
    return await this.requestJson<SitePublication>(
      "POST",
      `${sitePublicationPath(workspaceId, siteId)}/restore`,
      {},
      undefined,
      options,
    );
  }

  /** Abuse reports visitors filed against a published Site. */
  async listSiteAbuseReports(
    workspaceId: string,
    siteId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ reports: SiteAbuseReport[] }> {
    return await this.requestJson<{ reports: SiteAbuseReport[] }>(
      "GET",
      `${sitePublicationPath(workspaceId, siteId)}/reports`,
      undefined,
      undefined,
      options,
    );
  }

  /** Close an abuse report as dismissed or actioned. */
  async updateSiteAbuseReport(
    workspaceId: string,
    siteId: string,
    reportId: string,
    request: { status: "dismissed" | "actioned" },
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteAbuseReport> {
    return await this.requestJson<SiteAbuseReport>(
      "PATCH",
      `${sitePublicationPath(workspaceId, siteId)}/reports/${encodeURIComponent(reportId)}`,
      request,
      undefined,
      options,
    );
  }

  /** The workspace's default limit profile for published Sites. */
  async getSiteLimitProfile(
    workspaceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteLimitProfile> {
    return await this.requestJson<SiteLimitProfile>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/site-limit-profile`,
      undefined,
      undefined,
      options,
    );
  }

  /** Change the workspace's default limit profile for published Sites. Needs a workspace admin. */
  async updateSiteLimitProfile(
    workspaceId: string,
    profile: SiteLimitProfile,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteLimitProfile> {
    return await this.requestJson<SiteLimitProfile>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/site-limit-profile`,
      profile,
      undefined,
      options,
    );
  }

  /**
   * Let the signed-in person open a published Site: returns a one-time code,
   * bound to the Site host, PKCE challenge and redirect, inside `redirectTo`.
   * 403 `site_access_denied` when they may not open the Site.
   */
  async authorizeSiteViewer(
    request: SiteAuthAuthorizeRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SiteAuthAuthorizeResponse> {
    return await this.requestJson<SiteAuthAuthorizeResponse>(
      "POST",
      "/v1/site-auth/authorize",
      request,
      undefined,
      options,
    );
  }
}

/** Finding, importing, installing and changing Skills. @internal */
class SkillsApi extends SitesApi {
  async searchPublicSkills(workspaceId: string, query: string) {
    return this.requestJson<{
      provider: "skills_sh";
      query: string;
      items: Array<{
        id: string;
        name: string;
        source: string;
        skillId: string;
        url: string;
        installs: number;
      }>;
      nextCursor: null;
    }>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/skills/search?q=${encodeURIComponent(query)}`,
    );
  }

  /** Resolve one public skills.sh or GitHub Skill folder to an immutable review preview. */
  async previewSkillImport(
    workspaceId: string,
    request: PreviewSkillImportRequest,
  ): Promise<SkillImportPreview> {
    return await this.requestJson<SkillImportPreview>(
      "POST",
      `/v1/workspaces/${workspaceId}/skills/preview`,
      request,
    );
  }

  /** Install only the exact commit and full-content digest accepted during preview. */
  async installSkill(workspaceId: string, request: InstallSkillRequest): Promise<InstalledSkill> {
    return await this.requestJson<InstalledSkill>(
      "POST",
      `/v1/workspaces/${workspaceId}/skills/install`,
      request,
    );
  }

  /** List Skills from the authoritative Plugin/Skill-Facet installation ledger. */
  async listInstalledSkills(workspaceId: string): Promise<ListInstalledSkillsResponse> {
    return await this.requestJson<ListInstalledSkillsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/skills`,
    );
  }

  /** Reviewed library skills to add with `installLibrarySkill`; `enabled` once added. */
  async listLibrarySkills(
    workspaceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<CapabilityCatalogItem[]> {
    const response = await this.requestJson<ListLibrarySkillsResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/skills/library`,
      undefined,
      undefined,
      options,
    );
    return response.skills;
  }

  /** Shared authored/installed catalog metadata. File bodies are read on demand. */
  async listWorkspaceSkills(
    workspaceId: string,
    options: {
      cursor?: string;
      limit?: number;
      sessionId?: string;
      /** Only Skills of this scope; `user` is the caller's own. */
      scope?: SkillScope;
    } = {},
  ): Promise<{ skills: SkillSummary[]; nextCursor: string | null }> {
    const query = new URLSearchParams();
    if (options.cursor !== undefined) query.set("cursor", options.cursor);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.sessionId !== undefined) query.set("sessionId", options.sessionId);
    if (options.scope !== undefined) query.set("scope", options.scope);
    const suffix = query.size ? `?${query.toString()}` : "";
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/skills/content${suffix}`);
  }

  async readWorkspaceSkill(
    workspaceId: string,
    skillId: string,
    revisionId?: string,
  ): Promise<SkillRecord> {
    const query = revisionId ? `?revisionId=${encodeURIComponent(revisionId)}` : "";
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/skills/content/${encodeURIComponent(skillId)}${query}`,
    );
  }

  async saveWorkspaceSkill(
    workspaceId: string,
    request: SaveWorkspaceSkillRequest,
  ): Promise<SkillWriteReceipt> {
    return this.requestJson("POST", `/v1/workspaces/${workspaceId}/skills/content/save`, request);
  }

  /** Save an organization Skill as a direct organization API key with account:admin. */
  async saveOrganizationSkill(
    workspaceId: string,
    request: SaveOrganizationSkillRequest,
  ): Promise<SkillWriteReceipt> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/organization-skills/save`,
      request,
    );
  }

  /** Permanently remove an organization Skill as a direct organization API key. */
  async removeOrganizationSkill(
    workspaceId: string,
    skillId: string,
    request: RemoveWorkspaceSkillRequest,
  ): Promise<SkillWriteReceipt> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/organization-skills/${encodeURIComponent(skillId)}/remove`,
      request,
    );
  }

  /** Change reach after creation as a direct organization API key. */
  async updateOrganizationSkillReach(
    workspaceId: string,
    skillId: string,
    reach: OrganizationSkillReach,
  ): Promise<{ reach: OrganizationSkillReach }> {
    return this.requestJson(
      "PUT",
      `/v1/workspaces/${workspaceId}/organization-skills/${encodeURIComponent(skillId)}/reach`,
      reach,
    );
  }

  /** Permanently remove a personal/workspace Skill and all its saved revisions. */
  async removeWorkspaceSkill(
    workspaceId: string,
    skillId: string,
    request: RemoveWorkspaceSkillRequest,
  ): Promise<SkillWriteReceipt> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/skills/content/${encodeURIComponent(skillId)}/remove`,
      request,
    );
  }

  async approveWorkspaceSkill(
    workspaceId: string,
    skillId: string,
    request: ApplyWorkspaceSkillRevisionRequest,
  ): Promise<SkillWriteReceipt> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/skills/content/${encodeURIComponent(skillId)}/approve`,
      request,
    );
  }

  async restoreWorkspaceSkill(
    workspaceId: string,
    skillId: string,
    request: ApplyWorkspaceSkillRevisionRequest,
  ): Promise<SkillWriteReceipt> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/skills/content/${encodeURIComponent(skillId)}/restore`,
      request,
    );
  }

  async rejectWorkspaceSkill(
    workspaceId: string,
    skillId: string,
    request: ApplyWorkspaceSkillRevisionRequest,
  ): Promise<SkillWriteReceipt> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/skills/content/${encodeURIComponent(skillId)}/reject`,
      request,
    );
  }

  /** Choose where an organization Skill works: every shared workspace (`null`)
   * or the listed ones, plus members' Personal workspaces when switched on.
   * Whoever may change the organization's Skills only. */
  async updateSkillReach(
    workspaceId: string,
    skillId: string,
    reach: OrganizationSkillReach,
  ): Promise<{ reach: OrganizationSkillReach }> {
    return this.requestJson(
      "PUT",
      `/v1/workspaces/${workspaceId}/skills/content/${encodeURIComponent(skillId)}/reach`,
      reach,
    );
  }

  /** Install one exact reviewed curated-library Skill through the Skill domain. */
  async installLibrarySkill(
    workspaceId: string,
    libraryId: string,
    request: InstallLibrarySkillRequest,
  ): Promise<InstalledSkill> {
    return await this.requestJson<InstalledSkill>(
      "POST",
      `/v1/workspaces/${workspaceId}/skills/library/${encodeURIComponent(libraryId)}/install`,
      request,
    );
  }

  async previewSkillUninstall(
    workspaceId: string,
    capabilityId: string,
  ): Promise<SkillUninstallPreview> {
    return await this.requestJson<SkillUninstallPreview>(
      "GET",
      `/v1/workspaces/${workspaceId}/skills/${encodeURIComponent(capabilityId)}/uninstall-preview`,
    );
  }

  /** Remove the direct owner under an optimistic installation-version fence. */
  async uninstallSkill(
    workspaceId: string,
    capabilityId: string,
    request: UninstallSkillRequest,
  ): Promise<UninstallSkillResult> {
    return await this.requestJson<UninstallSkillResult>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/skills/${encodeURIComponent(capabilityId)}`,
      request,
    );
  }
}

/** Slack bots, their channels and routes, and links between Slack users and members. @internal */
class SlackApi extends SkillsApi {
  /** Exchange one signed Slack bearer for durable, token-free continuation state. */
  async prepareSlackUserLinkAccess(
    workspaceId: string,
    request: PrepareSlackUserLinkAccessRequest,
  ): Promise<SlackUserLinkAccessRequest> {
    return await this.requestJson<SlackUserLinkAccessRequest>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/slack/user-link-intents`,
      request,
    );
  }

  async getSlackUserLinkAccess(
    workspaceId: string,
    requestId: string,
  ): Promise<SlackUserLinkAccessRequest> {
    return await this.requestJson<SlackUserLinkAccessRequest>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/slack/user-link-intents/${requestId}`,
    );
  }

  async requestSlackUserLinkWorkspaceAccess(
    workspaceId: string,
    requestId: string,
    request: SlackUserLinkAccessMutationRequest,
  ): Promise<SlackUserLinkAccessRequest> {
    return await this.requestJson<SlackUserLinkAccessRequest>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/slack/user-link-intents/${requestId}/request-access`,
      request,
    );
  }

  /**
   * Link the request's Slack account once the person confirmed it (offered as
   * `canLink`, naming the account in `slackAccountLabel`). Preparing a request
   * never links it; this confirmation is required for every link.
   */
  async linkSlackUserAsOrganizationMember(
    workspaceId: string,
    requestId: string,
    request: SlackUserLinkAccessMutationRequest,
  ): Promise<SlackUserLinkAccessRequest> {
    return await this.requestJson<SlackUserLinkAccessRequest>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/slack/user-link-intents/${requestId}/link`,
      request,
    );
  }

  async cancelSlackUserLinkAccess(
    workspaceId: string,
    requestId: string,
    request: SlackUserLinkAccessMutationRequest,
  ): Promise<SlackUserLinkAccessRequest> {
    return await this.requestJson<SlackUserLinkAccessRequest>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/slack/user-link-intents/${requestId}/cancel`,
      request,
    );
  }

  async listSlackUserLinkAccessRequests(
    workspaceId: string,
  ): Promise<SlackUserLinkAccessRequest[]> {
    const response = await this.requestJson<ListSlackUserLinkAccessRequestsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/members/access-requests/slack`,
    );
    return response.requests;
  }

  async approveSlackUserLinkAccessRequest(
    workspaceId: string,
    requestId: string,
    request: ApproveSlackUserLinkAccessRequest,
  ): Promise<SlackUserLinkAccessRequest> {
    return await this.requestJson<SlackUserLinkAccessRequest>(
      "POST",
      `/v1/workspaces/${workspaceId}/members/access-requests/slack/${requestId}/approve`,
      request,
    );
  }

  async denySlackUserLinkAccessRequest(
    workspaceId: string,
    requestId: string,
    request: SlackUserLinkAccessMutationRequest,
  ): Promise<SlackUserLinkAccessRequest> {
    return await this.requestJson<SlackUserLinkAccessRequest>(
      "POST",
      `/v1/workspaces/${workspaceId}/members/access-requests/slack/${requestId}/deny`,
      request,
    );
  }

  /** List the secret-free Slack team -> Opengeni tenant routing authority. */
  async listSlackInstallationBindings(workspaceId: string): Promise<SlackInstallationBinding[]> {
    const response = await this.requestJson<ListSlackInstallationBindingsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/connections/slack-bot/bindings`,
    );
    return response.bindings;
  }

  /** List verified local and explicitly organization-shared bots, excluding personal accounts. */
  async listAvailableOpenGeniSlackBots(workspaceId: string): Promise<AvailableOpenGeniSlackBots> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/connections/slack-bot/available`);
  }

  /** For an admin of a self-hosted install without a Slack app: how to create one. */
  async getOpenGeniSlackAppSetup(workspaceId: string): Promise<OpenGeniSlackAppSetup> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/connections/slack-bot/app-setup`);
  }

  /** Read configured sharing independently of installation credential health. */
  async getOpenGeniSlackBotOrganizationAccess(
    workspaceId: string,
    connectionId: string,
  ): Promise<OpenGeniSlackBotOrganizationAccess> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}/slack-bot/organization-access`,
    );
  }

  /** An organization administrator may share an installed bot with authorized workspaces. */
  async setOpenGeniSlackBotOrganizationAccess(
    workspaceId: string,
    connectionId: string,
    request: UpdateOpenGeniSlackBotOrganizationAccess,
  ): Promise<OpenGeniSlackBotOrganizationAccess> {
    return this.requestJson(
      "PUT",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}/slack-bot/organization-access`,
      request,
    );
  }

  /** Start the public Slack installation flow for the workspace-shared Opengeni bot. */
  async startOpenGeniSlackBotInstall(
    workspaceId: string,
    request: OpenGeniSlackBotInstallRequest = {},
  ): Promise<OpenGeniSlackBotInstallStart> {
    return await this.requestJson<OpenGeniSlackBotInstallStart>(
      "POST",
      `/v1/workspaces/${workspaceId}/connections/slack-bot/install`,
      request,
    );
  }

  async listOpenGeniSlackReactionChannels(
    workspaceId: string,
    connectionId: string,
    cursor?: string,
  ): Promise<SlackReactionChannelListResponse> {
    const query = new URLSearchParams({ connectionId });
    if (cursor) query.set("cursor", cursor);
    return await this.requestJson<SlackReactionChannelListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/slack/reaction-channels?${query}`,
    );
  }

  async listOpenGeniSlackChannelRoutes(
    workspaceId: string,
    connectionId: string,
  ): Promise<SlackChannelRouteListResponse> {
    const query = new URLSearchParams({ connectionId });
    return await this.requestJson<SlackChannelRouteListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/slack/channel-routes?${query}`,
    );
  }

  async updateOpenGeniSlackChannelRoutes(
    workspaceId: string,
    request: UpdateSlackChannelRoutesRequest,
  ): Promise<void> {
    await this.requestJson<{ ok: boolean }>(
      "PUT",
      `/v1/workspaces/${workspaceId}/integrations/slack/channel-routes`,
      request,
    );
  }

  /** Every Slack agent in the workspace's organization. Any member may read them. */
  async listOpenGeniSlackAgents(workspaceId: string): Promise<SlackAgentListResponse> {
    return await this.requestJson<SlackAgentListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/slack/agents`,
    );
  }

  /** Create a Slack agent that always works in `workspaceId`. */
  async createOpenGeniSlackAgent(
    workspaceId: string,
    request: CreateSlackAgentRequest,
  ): Promise<SlackAgentResponse> {
    return await this.requestJson<SlackAgentResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/slack/agents`,
      request,
    );
  }

  /** Change a Slack agent; `workspaceId` is the workspace the agent works in. */
  async updateOpenGeniSlackAgent(
    workspaceId: string,
    agentId: string,
    request: UpdateSlackAgentRequest,
    options: SlackAgentInstallationOptions = {},
  ): Promise<SlackAgentResponse> {
    return await this.requestJson<SlackAgentResponse>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/integrations/slack/agents/${encodeURIComponent(agentId)}${slackAgentInstallationQuery(options)}`,
      request,
    );
  }

  /** Delete a Slack agent; `workspaceId` is the workspace the agent works in. */
  async deleteOpenGeniSlackAgent(
    workspaceId: string,
    agentId: string,
    options: SlackAgentInstallationOptions = {},
  ): Promise<{ deleted: boolean }> {
    return await this.requestJson<{ deleted: boolean }>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/integrations/slack/agents/${encodeURIComponent(agentId)}${slackAgentInstallationQuery(options)}`,
    );
  }

  /** Slack channels the Opengeni app is already in, where the agent can be introduced. */
  async listOpenGeniSlackAgentChannels(
    workspaceId: string,
    agentId: string,
    cursor?: string,
    options: SlackAgentInstallationOptions = {},
  ): Promise<SlackAgentChannelListResponse> {
    const query = slackAgentInstallationQuery(options, cursor ? { cursor } : {});
    return await this.requestJson<SlackAgentChannelListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/slack/agents/${encodeURIComponent(agentId)}/channels${query}`,
    );
  }

  /** Post a short intro of the agent in each chosen channel. */
  async postOpenGeniSlackAgentIntro(
    workspaceId: string,
    agentId: string,
    request: SlackAgentIntroRequest,
    options: SlackAgentInstallationOptions = {},
  ): Promise<SlackAgentIntroResponse> {
    return await this.requestJson<SlackAgentIntroResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/slack/agents/${encodeURIComponent(agentId)}/intro${slackAgentInstallationQuery(options)}`,
      request,
    );
  }

  /** Update messages about Slack agents for one Slack installation. */
  async getOpenGeniSlackAgentUpdateSettings(
    workspaceId: string,
    connectionId: string,
  ): Promise<SlackAgentUpdateSettings> {
    return await this.requestJson<SlackAgentUpdateSettings>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/slack/agent-updates?connectionId=${encodeURIComponent(connectionId)}`,
    );
  }

  /** An organization admin turns update messages on or off, or limits them to channel posts. */
  async setOpenGeniSlackAgentUpdateSettings(
    workspaceId: string,
    request: UpdateSlackAgentUpdateSettingsRequest,
  ): Promise<SlackAgentUpdateSettings> {
    return await this.requestJson<SlackAgentUpdateSettings>(
      "PUT",
      `/v1/workspaces/${workspaceId}/integrations/slack/agent-updates`,
      request,
    );
  }

  /** An organization admin sends one update message to their own linked Slack account now. */
  async previewOpenGeniSlackAgentUpdate(
    workspaceId: string,
    request: SlackAgentUpdatePreviewRequest,
  ): Promise<SlackAgentUpdatePreviewResponse> {
    return await this.requestJson<SlackAgentUpdatePreviewResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/slack/agent-updates/preview`,
      request,
    );
  }
}

/** Claude, Codex, SuperGrok and Antigravity subscription accounts. @internal */
class SubscriptionAccountsApi extends SlackApi {
  /** Read metadata for one organization-owned model-provider connection. */
  async getWorkspaceClaudeSubscriptionUsage(workspaceId: string): Promise<ClaudeSubscriptionUsage> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/model-providers/claude_subscription/usage`,
    );
  }

  /** Pooled account limits and forecasts; does not contact providers. */
  async getWorkspaceSubscriptionUsagePools(
    workspaceId: string,
  ): Promise<SubscriptionUsagePoolsResponse> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/subscription-usage-pools`);
  }

  /** Organization subscription limits; uses the account-list administrator boundary. */
  async getOrganizationSubscriptionUsagePools(
    organizationId: string,
  ): Promise<SubscriptionUsagePoolsResponse> {
    return this.requestJson("GET", `/v1/organizations/${organizationId}/subscription-usage-pools`);
  }

  /**
   * The signed-in person's accounts only. No shared or organization scope.
   * Newer servers add each account's last Gemini usage reading and models
   * (`AntigravityAccountsResponse`).
   */
  async listAntigravityAccounts(workspaceId: string): Promise<{
    accounts: SubscriptionAccountSummary[];
    activeAccountId: string | null;
    source: "user";
    organizationId: string;
    settings: SubscriptionPoolSettings;
  }> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/antigravity/accounts`);
  }

  /** Rename one of your Google Antigravity accounts; null goes back to its email. */
  async renameAntigravityAccount(
    workspaceId: string,
    accountId: string,
    label: string | null,
  ): Promise<{ updated: true }> {
    return this.requestJson(
      "PATCH",
      `/v1/workspaces/${workspaceId}/antigravity/accounts/${encodeURIComponent(accountId)}`,
      { label },
    );
  }

  /** Turn one of your Google Antigravity accounts on or off for new work. */
  async setAntigravityAccountAllocator(
    workspaceId: string,
    accountId: string,
    input: { enabled: boolean; expectedVersion: number },
  ): Promise<{
    allocatorEnabled: boolean;
    allocatorVersion: number;
    allocatorUpdatedAt: string | null;
    changed: boolean;
  }> {
    return this.requestJson(
      "PATCH",
      `/v1/workspaces/${workspaceId}/antigravity/accounts/${encodeURIComponent(accountId)}/allocator`,
      input,
    );
  }

  /**
   * Open Google's sign-in page in the browser. It shows a code; finish with
   * antigravityConnectComplete. Reconnecting binds sign-in to the existing account.
   */
  async antigravityConnectStart(
    workspaceId: string,
    accountId?: string,
  ): Promise<{ authorizationUrl: string; connectToken: string }> {
    return this.requestJson("POST", `/v1/workspaces/${workspaceId}/antigravity/connect/start`, {
      scope: "user",
      accountId,
    });
  }

  /** Finish the sign-in with the code (or callback address) Google showed. */
  async antigravityConnectComplete(
    workspaceId: string,
    input: { connectToken: string; code: string },
  ): Promise<{ outcome: "connected" }> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/antigravity/connect/complete`,
      input,
    );
  }

  async disconnectAntigravityAccount(
    workspaceId: string,
    accountId: string,
  ): Promise<{ ok: true }> {
    return this.requestJson(
      "DELETE",
      `/v1/workspaces/${workspaceId}/antigravity/accounts/${encodeURIComponent(accountId)}`,
      {},
    );
  }

  async listClaudeSubscriptionAccounts(
    workspaceId: string,
  ): Promise<ClaudeSubscriptionAccountsResponse> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/claude/accounts`);
  }
  async activateClaudeSubscriptionAccount(
    workspaceId: string,
    accountId: string,
  ): Promise<{ activated: boolean; accountId: string }> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/claude/accounts/${encodeURIComponent(accountId)}/activate`,
      {},
    );
  }
  async setClaudeSubscriptionRotationSettings(
    workspaceId: string,
    request: { rotationEnabled: boolean },
  ): Promise<SubscriptionPoolSettings> {
    return this.requestJson("PATCH", `/v1/workspaces/${workspaceId}/claude/settings`, request);
  }
  async setClaudeSubscriptionAccountAllocator(
    workspaceId: string,
    accountId: string,
    request: { enabled: boolean; expectedVersion: number },
  ): Promise<unknown> {
    return this.requestJson(
      "PATCH",
      `/v1/workspaces/${workspaceId}/claude/accounts/${encodeURIComponent(accountId)}/allocator`,
      request,
    );
  }
  async renameClaudeSubscriptionAccount(
    workspaceId: string,
    accountId: string,
    label: string | null,
  ): Promise<ClaudeSubscriptionAccount> {
    return this.requestJson(
      "PATCH",
      `/v1/workspaces/${workspaceId}/claude/accounts/${encodeURIComponent(accountId)}`,
      { label },
    );
  }
  async disconnectClaudeSubscriptionAccount(
    workspaceId: string,
    accountId: string,
  ): Promise<unknown> {
    return this.requestJson(
      "DELETE",
      `/v1/workspaces/${workspaceId}/claude/accounts/${encodeURIComponent(accountId)}`,
      {},
    );
  }
  async getClaudeSubscriptionAccountUsage(
    workspaceId: string,
    accountId: string,
  ): Promise<ClaudeSubscriptionUsage> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/claude/accounts/${encodeURIComponent(accountId)}/usage`,
    );
  }
  async refreshClaudeSubscriptionAccountUsage(
    workspaceId: string,
    accountId: string,
  ): Promise<ClaudeSubscriptionUsage> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/claude/accounts/${encodeURIComponent(accountId)}/usage/refresh`,
      {},
    );
  }

  /**
   * Use one limit reset grant of a Claude account. Reuse `requestId` when
   * the answer is `retryable`: Claude settles each request id once.
   */
  async claimClaudeSubscriptionAccountLimitReset(
    workspaceId: string,
    accountId: string,
    request: ClaimClaudeLimitResetRequest,
  ): Promise<ClaimClaudeLimitResetResponse> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/claude/accounts/${encodeURIComponent(accountId)}/limit-resets/claim`,
      request,
    );
  }

  async listOrganizationClaudeSubscriptionAccounts(
    organizationId: string,
  ): Promise<ClaudeSubscriptionAccountsResponse> {
    return this.requestJson("GET", `/v1/organizations/${organizationId}/claude/accounts`);
  }
  async activateOrganizationClaudeSubscriptionAccount(
    organizationId: string,
    accountId: string,
  ): Promise<{ updated: boolean }> {
    return this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/claude/accounts/${encodeURIComponent(accountId)}/activate`,
      {},
    );
  }
  async setOrganizationClaudeSubscriptionRotationSettings(
    organizationId: string,
    request: { rotationEnabled: boolean },
  ): Promise<SubscriptionPoolSettings> {
    return this.requestJson(
      "PATCH",
      `/v1/organizations/${organizationId}/claude/settings`,
      request,
    );
  }
  async setOrganizationClaudeSubscriptionAccountAllocator(
    organizationId: string,
    accountId: string,
    request: { enabled: boolean; expectedVersion: number },
  ): Promise<unknown> {
    return this.requestJson(
      "PATCH",
      `/v1/organizations/${organizationId}/claude/accounts/${encodeURIComponent(accountId)}/allocator`,
      request,
    );
  }
  async renameOrganizationClaudeSubscriptionAccount(
    organizationId: string,
    accountId: string,
    label: string | null,
  ): Promise<{ updated: boolean }> {
    return this.requestJson(
      "PATCH",
      `/v1/organizations/${organizationId}/claude/accounts/${encodeURIComponent(accountId)}`,
      { label },
    );
  }
  async disconnectOrganizationClaudeSubscriptionAccount(
    organizationId: string,
    accountId: string,
  ): Promise<unknown> {
    return this.requestJson(
      "DELETE",
      `/v1/organizations/${organizationId}/claude/accounts/${encodeURIComponent(accountId)}`,
      {},
    );
  }
  async getOrganizationClaudeSubscriptionAccountUsage(
    organizationId: string,
    accountId: string,
  ): Promise<ClaudeSubscriptionUsage> {
    return this.requestJson(
      "GET",
      `/v1/organizations/${organizationId}/claude/accounts/${encodeURIComponent(accountId)}/usage`,
    );
  }
  async refreshOrganizationClaudeSubscriptionAccountUsage(
    organizationId: string,
    accountId: string,
  ): Promise<ClaudeSubscriptionUsage> {
    return this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/claude/accounts/${encodeURIComponent(accountId)}/usage/refresh`,
      {},
    );
  }

  /** Use one limit reset grant of an organization Claude account (see the workspace variant). */
  async claimOrganizationClaudeSubscriptionAccountLimitReset(
    organizationId: string,
    accountId: string,
    request: ClaimClaudeLimitResetRequest,
  ): Promise<ClaimClaudeLimitResetResponse> {
    return this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/claude/accounts/${encodeURIComponent(accountId)}/limit-resets/claim`,
      request,
    );
  }

  async connectClaudeSubscriptionSetupToken(
    workspaceId: string,
    request: Omit<ClaudeSubscriptionSetupTokenRequest, "scope"> & {
      scope?: "workspace" | "user";
    },
  ): Promise<ClaudeSubscriptionOAuthCompleteResponse> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/claude/accounts/setup-token`,
      request,
    );
  }
  async connectOrganizationClaudeSubscriptionSetupToken(
    organizationId: string,
    request: Omit<ClaudeSubscriptionSetupTokenRequest, "scope">,
  ): Promise<ClaudeSubscriptionOAuthCompleteResponse> {
    return this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/claude/accounts/setup-token`,
      request,
    );
  }
  /** Sign in with model and profile access; no inference request is made. */
  async startWorkspaceClaudeSubscriptionOAuth(
    workspaceId: string,
    request: Partial<ClaudeSubscriptionOAuthStartRequest> = {},
  ): Promise<ClaudeSubscriptionOAuthStartResponse> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/model-providers/claude_subscription/oauth/start`,
      request,
    );
  }

  async completeWorkspaceClaudeSubscriptionOAuth(
    workspaceId: string,
    request: ClaudeSubscriptionOAuthCompleteRequest,
  ): Promise<ClaudeSubscriptionOAuthCompleteResponse> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/model-providers/claude_subscription/oauth/complete`,
      request,
    );
  }

  async startOrganizationClaudeSubscriptionOAuth(
    organizationId: string,
    request: Pick<ClaudeSubscriptionOAuthStartRequest, "reconnectAccountId"> = {},
  ): Promise<ClaudeSubscriptionOAuthStartResponse> {
    return this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/model-providers/claude_subscription/oauth/start`,
      request,
    );
  }

  async completeOrganizationClaudeSubscriptionOAuth(
    organizationId: string,
    request: ClaudeSubscriptionOAuthCompleteRequest,
  ): Promise<ClaudeSubscriptionOAuthCompleteResponse> {
    return this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/model-providers/claude_subscription/oauth/complete`,
      request,
    );
  }

  async refreshWorkspaceClaudeSubscriptionUsage(
    workspaceId: string,
  ): Promise<ClaudeSubscriptionUsage> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/model-providers/claude_subscription/usage/refresh`,
      {},
    );
  }

  async getOrganizationClaudeSubscriptionUsage(
    organizationId: string,
  ): Promise<ClaudeSubscriptionUsage> {
    return this.requestJson(
      "GET",
      `/v1/organizations/${organizationId}/model-providers/claude_subscription/usage`,
    );
  }

  async refreshOrganizationClaudeSubscriptionUsage(
    organizationId: string,
  ): Promise<ClaudeSubscriptionUsage> {
    return this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/model-providers/claude_subscription/usage/refresh`,
      {},
    );
  }

  /** Connection state + the codex models the workspace may select (empty until connected). */
  async codexStatus(workspaceId: string): Promise<CodexConnectionStatus> {
    return await this.requestJson<CodexConnectionStatus>(
      "GET",
      `/v1/workspaces/${workspaceId}/codex/status`,
    );
  }

  /**
   * Begin device-code login: show `userCode` at `verificationUri`, then poll
   * with `state`. `scope: "user"` connects the person's own subscription from
   * this workspace; it is kept in their own Personal workspace.
   */
  async codexConnectStart(
    workspaceId: string,
    options: { scope?: "user" } = {},
  ): Promise<CodexConnectStart> {
    // Always a JSON body: signed-in browsers are admitted to subscription
    // mutations only as same-origin JSON requests.
    return await this.requestJson<CodexConnectStart>(
      "POST",
      `/v1/workspaces/${workspaceId}/codex/connect/start`,
      options.scope ? { scope: options.scope } : {},
    );
  }

  /** Poll device-code authorization with the `state` from {@link codexConnectStart}. */
  async codexConnectPoll(workspaceId: string, state: string): Promise<CodexConnectPoll> {
    return await this.requestJson<CodexConnectPoll>(
      "POST",
      `/v1/workspaces/${workspaceId}/codex/connect/poll`,
      { state },
    );
  }

  /** Remaining usage / limits for the connected (ACTIVE) subscription. Back-compat. */
  async codexUsage(workspaceId: string): Promise<CodexUsage> {
    return await this.requestJson<CodexUsage>("GET", `/v1/workspaces/${workspaceId}/codex/usage`);
  }

  /** Live per-account usage read (refreshes THIS account's bearer; writes the cache). */
  async codexAccountUsage(workspaceId: string, accountId: string): Promise<CodexUsage> {
    return await this.requestJson<CodexUsage>(
      "GET",
      `/v1/workspaces/${workspaceId}/codex/accounts/${accountId}/usage`,
    );
  }

  /** Inspect an organization account even when it is paused or assigned nowhere. */
  async organizationCodexAccountUsage(
    organizationId: string,
    accountId: string,
  ): Promise<CodexUsage> {
    return await this.requestJson<CodexUsage>(
      "GET",
      `/v1/organizations/${organizationId}/codex/accounts/${encodeURIComponent(accountId)}/usage`,
    );
  }

  /** Batched live refresh across every connected account, keyed by credential id. */
  async refreshCodexUsage(workspaceId: string): Promise<{ usage: CodexUsageMap }> {
    return await this.requestJson<{ usage: CodexUsageMap }>(
      "POST",
      `/v1/workspaces/${workspaceId}/codex/usage/refresh`,
    );
  }

  /**
   * Independently-settled quota + reset-credit overview for every account.
   * By default it reads the provider live. `source: "stored"` answers at once
   * from each account's last saved usage reading and reset count, with no
   * provider call (reset details are then `count_only`, or `unknown` with no
   * saved count, and nothing is actionable): show it first, then replace it
   * with the live overview.
   */
  async codexOverview(
    workspaceId: string,
    options: { source?: "stored" | "live" } = {},
  ): Promise<CodexOverviewResponse> {
    return await this.requestJson<CodexOverviewResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/codex/overview${options.source === "stored" ? "?source=stored" : ""}`,
    );
  }

  /** Disconnect ALL accounts (legacy workspace-wide). Prefer `disconnectCodexAccount`. */
  async codexDisconnect(workspaceId: string): Promise<{ disconnected: boolean }> {
    return await this.requestJson<{ disconnected: boolean }>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/codex`,
    );
  }

  /** List every connected Codex account + the workspace active pointer + settings. */
  async listCodexAccounts(workspaceId: string): Promise<CodexAccountsResponse> {
    return await this.requestJson<CodexAccountsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/codex/accounts`,
    );
  }

  /**
   * Session-authorized Codex choices plus the current accepted account.
   * @deprecated Use getSessionModelAccount for provider-neutral choices.
   */
  async listSessionCodexAccounts(
    workspaceId: string,
    sessionId: string,
  ): Promise<SessionCodexAccountsResponse> {
    return await this.requestJson<SessionCodexAccountsResponse>(
      "GET",
      `${sessionPath(workspaceId, sessionId)}/codex-accounts`,
    );
  }

  /** Switch the workspace ACTIVE Codex account (the one unpinned sessions use). */
  async activateCodexAccount(
    workspaceId: string,
    accountId: string,
  ): Promise<{ activated: boolean; accountId: string }> {
    return await this.requestJson<{ activated: boolean; accountId: string }>(
      "POST",
      `/v1/workspaces/${workspaceId}/codex/accounts/${accountId}/activate`,
    );
  }

  /** Designate one owner-connected subscription for Apps only. */
  async designateCodexAppsAccount(
    workspaceId: string,
    accountId: string,
    expectedVersion: number,
  ): Promise<CodexAppsUpdate> {
    return await this.requestJson<CodexAppsUpdate>(
      "POST",
      `/v1/workspaces/${workspaceId}/codex/apps`,
      { accountId, expectedVersion },
    );
  }

  /** Clear the Apps credential without changing any inference selection. */
  async clearCodexAppsAccount(
    workspaceId: string,
    expectedVersion: number,
  ): Promise<CodexAppsUpdate> {
    return await this.requestJson<CodexAppsUpdate>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/codex/apps`,
      { expectedVersion },
    );
  }

  /** Enable or disable Codex auto-rotation. Returns the effective settings. */
  async setCodexRotationSettings(
    workspaceId: string,
    patch: {
      rotationEnabled?: boolean;
      /** @deprecated Rotation now has one effective sharded strategy. */
      rotationStrategy?: CodexRotationSettings["rotationStrategy"];
    },
  ): Promise<CodexRotationSettings> {
    return await this.requestJson<CodexRotationSettings>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/codex/settings`,
      patch,
    );
  }

  /** Toggle only NEW automatic allocations under independent allocator OCC. */
  async setCodexAccountAllocator(
    workspaceId: string,
    accountId: string,
    input: { enabled: boolean; expectedVersion: number },
  ): Promise<CodexAllocatorUpdate> {
    return await this.requestJson<CodexAllocatorUpdate>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/codex/accounts/${accountId}/allocator`,
      input,
    );
  }

  /** Disconnect ONE Codex account by id (re-picks active when the removed one was active). */
  async disconnectCodexAccount(
    workspaceId: string,
    accountId: string,
  ): Promise<{ disconnected: boolean; newActiveId: string | null }> {
    return await this.requestJson<{
      disconnected: boolean;
      newActiveId: string | null;
    }>("DELETE", `/v1/workspaces/${workspaceId}/codex/accounts/${accountId}`);
  }

  /** Rename a Codex account (label only in P1). */
  async renameCodexAccount(
    workspaceId: string,
    accountId: string,
    label: string | null,
  ): Promise<CodexAccount> {
    return await this.requestJson<CodexAccount>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/codex/accounts/${accountId}`,
      { label },
    );
  }

  /**
   * Pin/unpin a Codex account without changing another provider's binding.
   * @deprecated Use setSessionModelAccount with provider: "codex" and
   * connectionId: null for Automatic, or the selected account id.
   */
  async pinSessionCodexAccount(
    workspaceId: string,
    sessionId: string,
    target: string,
  ): Promise<{ pinned: string; appliedTo?: "waiting_turn" | "next_turn" }> {
    return await this.requestJson<{
      pinned: string;
      appliedTo?: "waiting_turn" | "next_turn";
    }>("POST", `${sessionPath(workspaceId, sessionId)}/codex-account`, {
      target,
    });
  }

  async listOrganizationSuperGrokAccounts(
    organizationId: string,
  ): Promise<SuperGrokAccountsResponse> {
    return await this.requestJson("GET", `/v1/organizations/${organizationId}/supergrok/accounts`);
  }
  async organizationSupergrokConnectStart(organizationId: string): Promise<SuperGrokConnectStart> {
    return await this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/supergrok/connect/start`,
      {},
    );
  }
  async organizationSupergrokConnectPoll(
    organizationId: string,
    state: string,
  ): Promise<SuperGrokConnectPoll> {
    return await this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/supergrok/connect/poll`,
      { state },
    );
  }
  async activateOrganizationSuperGrokAccount(
    organizationId: string,
    accountId: string,
  ): Promise<{ updated: boolean }> {
    return await this.requestJson(
      "POST",
      `/v1/organizations/${organizationId}/supergrok/accounts/${accountId}/activate`,
      {},
    );
  }
  async setOrganizationSuperGrokRotationSettings(
    organizationId: string,
    patch: { rotationEnabled: boolean },
  ): Promise<SuperGrokRotationSettings> {
    return await this.requestJson(
      "PATCH",
      `/v1/organizations/${organizationId}/supergrok/settings`,
      patch,
    );
  }
  async setOrganizationSuperGrokAccountAllocator(
    organizationId: string,
    accountId: string,
    input: { enabled: boolean; expectedVersion: number },
  ): Promise<{ updated: boolean }> {
    return await this.requestJson(
      "PATCH",
      `/v1/organizations/${organizationId}/supergrok/accounts/${accountId}/allocator`,
      input,
    );
  }
  async renameOrganizationSuperGrokAccount(
    organizationId: string,
    accountId: string,
    label: string | null,
  ): Promise<{ updated: boolean }> {
    return await this.requestJson(
      "PATCH",
      `/v1/organizations/${organizationId}/supergrok/accounts/${accountId}`,
      { label },
    );
  }
  async disconnectOrganizationSuperGrokAccount(
    organizationId: string,
    accountId: string,
  ): Promise<{ disconnected: boolean }> {
    return await this.requestJson(
      "DELETE",
      `/v1/organizations/${organizationId}/supergrok/accounts/${accountId}`,
      {},
    );
  }

  async supergrokStatus(workspaceId: string): Promise<SuperGrokConnectionStatus> {
    return await this.requestJson<SuperGrokConnectionStatus>(
      "GET",
      `/v1/workspaces/${workspaceId}/supergrok/status`,
    );
  }

  async supergrokConnectStart(
    workspaceId: string,
    scope: Exclude<SuperGrokAccountScope, "organization"> = "workspace",
  ): Promise<SuperGrokConnectStart> {
    return await this.requestJson<SuperGrokConnectStart>(
      "POST",
      `/v1/workspaces/${workspaceId}/supergrok/connect/start`,
      { scope },
    );
  }

  async supergrokConnectPoll(workspaceId: string, state: string): Promise<SuperGrokConnectPoll> {
    return await this.requestJson<SuperGrokConnectPoll>(
      "POST",
      `/v1/workspaces/${workspaceId}/supergrok/connect/poll`,
      { state },
    );
  }

  async listSuperGrokAccounts(workspaceId: string): Promise<SuperGrokAccountsResponse> {
    return await this.requestJson<SuperGrokAccountsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/supergrok/accounts`,
    );
  }

  async activateSuperGrokAccount(
    workspaceId: string,
    accountId: string,
  ): Promise<{ activated: boolean; accountId: string }> {
    return await this.requestJson<{ activated: boolean; accountId: string }>(
      "POST",
      `/v1/workspaces/${workspaceId}/supergrok/accounts/${accountId}/activate`,
      {},
    );
  }

  async setSuperGrokRotationSettings(
    workspaceId: string,
    patch: { rotationEnabled: boolean },
  ): Promise<SuperGrokRotationSettings> {
    return await this.requestJson<SuperGrokRotationSettings>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/supergrok/settings`,
      patch,
    );
  }

  async setSuperGrokAccountAllocator(
    workspaceId: string,
    accountId: string,
    input: { enabled: boolean; expectedVersion: number },
  ): Promise<SuperGrokAllocatorUpdate> {
    return await this.requestJson<SuperGrokAllocatorUpdate>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/supergrok/accounts/${accountId}/allocator`,
      input,
    );
  }

  async renameSuperGrokAccount(
    workspaceId: string,
    accountId: string,
    label: string | null,
  ): Promise<SuperGrokAccount> {
    return await this.requestJson<SuperGrokAccount>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/supergrok/accounts/${accountId}`,
      { label },
    );
  }

  async disconnectSuperGrokAccount(
    workspaceId: string,
    accountId: string,
  ): Promise<{ disconnected: boolean; newActiveId: string | null }> {
    return await this.requestJson<{
      disconnected: boolean;
      newActiveId: string | null;
    }>("DELETE", `/v1/workspaces/${workspaceId}/supergrok/accounts/${accountId}`, {});
  }
}

/** Workspace webhooks and their deliveries. @internal */
class WebhooksApi extends SubscriptionAccountsApi {
  async listWorkspaceWebhooks(workspaceId: string): Promise<ListWorkspaceWebhooksResponse> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/webhooks`);
  }

  /** Create a webhook. The signing secret is returned only in this response. */
  async createWorkspaceWebhook(
    workspaceId: string,
    request: CreateWorkspaceWebhookRequest,
  ): Promise<CreateWorkspaceWebhookResponse> {
    return this.requestJson("POST", `/v1/workspaces/${workspaceId}/webhooks`, request);
  }

  async updateWorkspaceWebhook(
    workspaceId: string,
    webhookId: string,
    request: UpdateWorkspaceWebhookRequest,
  ): Promise<WorkspaceWebhook> {
    return this.requestJson(
      "PATCH",
      `/v1/workspaces/${workspaceId}/webhooks/${webhookId}`,
      request,
    );
  }

  async deleteWorkspaceWebhook(workspaceId: string, webhookId: string): Promise<void> {
    await this.requestVoid("DELETE", `/v1/workspaces/${workspaceId}/webhooks/${webhookId}`);
  }

  async listWorkspaceWebhookDeliveries(
    workspaceId: string,
    webhookId: string,
    options: { limit?: number } = {},
  ): Promise<ListWorkspaceWebhookDeliveriesResponse> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/webhooks/${webhookId}/deliveries`,
      undefined,
      options.limit !== undefined ? { limit: String(options.limit) } : {},
    );
  }

  /** Queue a delivered or failed delivery again with a fresh attempt budget. */
  async redeliverWorkspaceWebhookDelivery(
    workspaceId: string,
    webhookId: string,
    deliveryId: string,
  ): Promise<WorkspaceWebhookDelivery> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/webhooks/${webhookId}/deliveries/${deliveryId}/redeliver`,
    );
  }
}

/** Workspace artifacts, editable documents, app packages and the sidebar. @internal */
class WorkspaceArtifactsApi extends WebhooksApi {
  /** Read-only, permission-filtered workspace or session output discovery. */
  async listArtifactCatalog(
    workspaceId: string,
    options: ArtifactCatalogListOptions & { signal?: AbortSignal } = {},
  ): Promise<ArtifactCatalogListResponse> {
    const query = new URLSearchParams();
    for (const key of [
      "sourceSessionId",
      "includeSubSessions",
      "q",
      "kind",
      "excludeKind",
      "sort",
      "status",
      "limit",
      "cursor",
    ] as const) {
      if (options[key] !== undefined) query.set(key, String(options[key]));
    }
    const suffix = query.size ? `?${query.toString()}` : "";
    return this.requestJson<ArtifactCatalogListResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/artifact-catalog${suffix}`,
      undefined,
      undefined,
      options,
    );
  }

  /** Idempotently set a workspace-shared pin; refresh the catalog after completion. */
  async updateArtifactPin(
    workspaceId: string,
    kind: ArtifactCatalogKind,
    artifactId: string,
    pinned: boolean,
    options: { signal?: AbortSignal } = {},
  ): Promise<ArtifactPinResponse> {
    return this.requestJson<ArtifactPinResponse>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/artifact-catalog/${encodeURIComponent(kind)}/${encodeURIComponent(artifactId)}/pin`,
      { pinned },
      undefined,
      options,
    );
  }

  /**
   * The sidebar as this person sees it: the workspace default with their own
   * changes on top, limited to apps they can open. Needs `workspace:read`.
   */
  async getSidebarLayout(
    workspaceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SidebarLayoutResponse> {
    return this.requestJson<SidebarLayoutResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/sidebar-layout`,
      undefined,
      undefined,
      options,
    );
  }

  /**
   * Change this person's own sidebar (`scope: "personal"`) or the workspace
   * default (`scope: "workspace"`, workspace admins). The changes apply
   * together; answers the updated sidebar.
   */
  async updateSidebarLayout(
    workspaceId: string,
    request: UpdateSidebarLayoutRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<SidebarLayoutResponse> {
    return this.requestJson<SidebarLayoutResponse>(
      "PATCH",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/sidebar-layout`,
      request,
      undefined,
      options,
    );
  }

  /**
   * The site icon of an outside link in this person's sidebar (an image),
   * or null when the site has none to show. Only links in their sidebar.
   */
  async getSidebarLinkIcon(
    workspaceId: string,
    url: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<Blob | null> {
    const correlationId = crypto.randomUUID();
    const response = await this.fetchImpl(
      this.url(
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/sidebar-layout/link-icon?url=${encodeURIComponent(url)}`,
      ),
      {
        method: "GET",
        headers: { ...this.headers(correlationId), Accept: "image/*" },
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    if (response.status === 404) {
      await cancelResponseBody(response, "sidebar link has no icon");
      return null;
    }
    if (!response.ok) throw await apiErrorFromResponse(response, { method: "GET", correlationId });
    return await response.blob();
  }

  async listWorkspaceArtifacts(
    workspaceId: string,
    options: WorkspaceArtifactListOptions & { signal?: AbortSignal } = {},
  ): Promise<WorkspaceArtifactListResponse> {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.status) query.set("status", options.status);
    if (options.sourceSessionId) query.set("sourceSessionId", options.sourceSessionId);
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    return await this.requestJson<WorkspaceArtifactListResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts${suffix}`,
      undefined,
      undefined,
      options,
    );
  }

  async getWorkspaceArtifact(
    workspaceId: string,
    artifactId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspaceArtifactDetailResponse> {
    return await this.requestJson<WorkspaceArtifactDetailResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(artifactId)}`,
      undefined,
      undefined,
      options,
    );
  }

  /**
   * The Site and its current version without its history: a cheap check for
   * whether a new version is live. Read `getWorkspaceArtifact` for history.
   */
  async getWorkspaceArtifactCurrent(
    workspaceId: string,
    artifactId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspaceArtifactCurrentResponse> {
    return await this.requestJson<WorkspaceArtifactCurrentResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(artifactId)}/current`,
      undefined,
      undefined,
      options,
    );
  }

  /**
   * A ticket for an open Site view's live connection (new versions and data
   * change hints). 404 when the deployment has no live hints; keep checking
   * with `getWorkspaceArtifactCurrent` then.
   */
  async createWorkspaceArtifactLiveTicket(
    workspaceId: string,
    artifactId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspaceArtifactLiveTicketResponse> {
    return await this.requestJson<WorkspaceArtifactLiveTicketResponse>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(artifactId)}/live`,
      undefined,
      undefined,
      options,
    );
  }

  /** Display-only HTML delivery: do not download the retained source bundle to render a Site. */
  async getWorkspaceArtifactHtml(
    workspaceId: string,
    artifactId: string,
    options: { versionId: string; signal?: AbortSignal },
  ): Promise<string> {
    const response = await this.requestResponse(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(artifactId)}/html`,
      { versionId: options.versionId },
      options,
    );
    return response.text();
  }

  async rollbackWorkspaceArtifact(
    workspaceId: string,
    artifactId: string,
    request: RollbackWorkspaceArtifactRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspaceArtifactMutationResponse> {
    return await this.requestJson<WorkspaceArtifactMutationResponse>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(artifactId)}/rollback`,
      request,
      undefined,
      options,
    );
  }

  /** Copies a Site's current version into a new Site you own, with the same visibility. */
  async duplicateWorkspaceArtifact(
    workspaceId: string,
    artifactId: string,
    request: DuplicateWorkspaceArtifactRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspaceArtifactMutationResponse> {
    return await this.requestJson<WorkspaceArtifactMutationResponse>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(artifactId)}/duplicate`,
      request,
      undefined,
      options,
    );
  }

  /** One package file of an app's current version (docs/app-packages.md). */
  async exportAppPackage(
    workspaceId: string,
    appId: string,
    request: AppPackageExportRequest = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<AppPackageExportResponse> {
    return await this.requestJson<AppPackageExportResponse>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(appId)}/package`,
      request,
      undefined,
      options,
    );
  }

  /** Installs a package file as a new app in this workspace (docs/app-packages.md). */
  async installAppPackage(
    workspaceId: string,
    request: AppPackageInstallRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppPackageInstallResponse> {
    return await this.requestJson<AppPackageInstallResponse>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/app-packages/install`,
      request,
      undefined,
      options,
    );
  }

  /**
   * Upgrades an app from a newer package (docs/app-packages.md#upgrade):
   * `dryRun` returns the plan; otherwise the package's version becomes the
   * app's new version and only its new data definitions run. `previous` (a
   * saved state's id from `listAppPackageStatus`, or `true` for the latest)
   * instead goes back to the app's state before an upgrade.
   */
  async upgradeAppPackage(
    workspaceId: string,
    appId: string,
    request: AppPackageUpgradeRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppPackageUpgradeResponse> {
    return await this.requestJson<AppPackageUpgradeResponse>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(appId)}/package/upgrade`,
      request,
      undefined,
      options,
    );
  }

  /** Ready-made apps; add one with `installAppPackage` and its `package`. */
  async listAppTemplates(
    workspaceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppTemplate[]> {
    const response = await this.requestJson<ListAppTemplatesResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/app-templates`,
      undefined,
      undefined,
      options,
    );
    return response.templates;
  }

  /**
   * Installed apps with their package version, local changes, Skills,
   * automations, restorable previous version and any ready-made update.
   */
  async listAppPackageStatus(
    workspaceId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AppPackageStatus[]> {
    const response = await this.requestJson<ListAppPackageStatusResponse>(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/app-packages/status`,
      undefined,
      undefined,
      options,
    );
    return response.apps;
  }

  async setWorkspaceArtifactStatus(
    workspaceId: string,
    artifactId: string,
    request: SetWorkspaceArtifactStatusRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspaceArtifactMutationResponse> {
    return await this.requestJson<WorkspaceArtifactMutationResponse>(
      "PATCH",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(artifactId)}/status`,
      request,
      undefined,
      options,
    );
  }

  /** Change who can see a Site: the whole workspace, or only you. Only its owner can. */
  async updateWorkspaceArtifactVisibility(
    workspaceId: string,
    artifactId: string,
    request: UpdateWorkspaceArtifactVisibilityRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<UpdateWorkspaceArtifactVisibilityResponse> {
    return await this.requestJson<UpdateWorkspaceArtifactVisibilityResponse>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(artifactId)}/visibility`,
      request,
      undefined,
      options,
    );
  }

  /** A static SVG picture of the artifact's current head (first page, slide or
   * sheet), for library thumbnails. Shapes and text only; no scripts. The URL
   * is stable, so a browser revalidates it by ETag (a 304 is a cheap read). */
  async getEditableArtifactPreview(
    workspaceId: string,
    artifactId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<string> {
    const response = await this.requestResponse(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/editable-artifacts/${encodeURIComponent(artifactId)}/preview`,
      undefined,
      { ...options, accept: "image/svg+xml" },
    );
    return await response.text();
  }

  /**
   * Change who can open a document, spreadsheet or presentation: the whole
   * workspace, or only you. Only its owner can, from the app.
   */
  async updateEditableArtifactVisibility(
    workspaceId: string,
    artifactId: string,
    request: UpdateEditableArtifactVisibilityRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<EditableArtifactResource> {
    return await this.requestJson<EditableArtifactResource>(
      "PUT",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/editable-artifacts/${encodeURIComponent(artifactId)}/visibility`,
      request,
      undefined,
      options,
    );
  }

  /**
   * Delete a document, spreadsheet or presentation by archiving it: it
   * leaves the Artifacts list and no longer opens or takes edits. One-way.
   */
  async archiveEditableArtifact(
    workspaceId: string,
    artifactId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<EditableArtifactResource> {
    return await this.requestJson<EditableArtifactResource>(
      "POST",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/editable-artifacts/${encodeURIComponent(artifactId)}/archive`,
      {},
      undefined,
      options,
    );
  }
}

/** Live events of a workspace: controls, activity and interaction revisions. @internal */
class WorkspaceEventsApi extends WorkspaceArtifactsApi {
  async listWorkspaceControlEvents(
    workspaceId: string,
    options: { after?: number; limit?: number } = {},
  ): Promise<WorkspaceControlEvent[]> {
    return (await this.listWorkspaceControlEventPage(workspaceId, options)).events;
  }

  /** Count/byte-bounded page plus an explicit continuation cursor. */
  async listWorkspaceControlEventPage(
    workspaceId: string,
    options: { after?: number; limit?: number } = {},
  ): Promise<WorkspaceControlEventPage> {
    const correlationId = crypto.randomUUID();
    const response = await this.fetchImpl(
      this.url(`/v1/workspaces/${workspaceId}/control-events`, {
        ...(options.after !== undefined ? { after: String(options.after) } : {}),
        ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
      }),
      {
        method: "GET",
        headers: { ...this.headers(correlationId), Accept: "application/json" },
      },
    );
    assertApiContractResponse(response, this.apiContractStrict);
    if (!response.ok) {
      throw await apiErrorFromResponse(response, {
        method: "GET",
        correlationId,
      });
    }
    await assertJsonResponse(response, { method: "GET", correlationId });
    const events = (await response.json()) as WorkspaceControlEvent[];
    const bytesHeader = response.headers.get("X-OpenGeni-Page-Bytes");
    const nextHeader = response.headers.get("X-OpenGeni-Next-After");
    const parsedBytes = bytesHeader === null ? Number.NaN : Number(bytesHeader);
    const parsedNext = nextHeader === null ? null : Number(nextHeader);
    return {
      events,
      bytes:
        Number.isSafeInteger(parsedBytes) && parsedBytes >= 0
          ? parsedBytes
          : new TextEncoder().encode(JSON.stringify(events)).byteLength,
      truncated: response.headers.get("X-OpenGeni-Page-Truncated") === "true",
      nextAfter:
        parsedNext !== null && Number.isSafeInteger(parsedNext) && parsedNext >= 0
          ? parsedNext
          : null,
    };
  }

  streamWorkspaceControlEvents(
    workspaceId: string,
    options: StreamSessionEventsOptions = {},
  ): AsyncGenerator<WorkspaceControlEvent, void, void> {
    return streamWorkspaceControlEvents(this.workspaceControlStreamTransport(workspaceId), options);
  }

  /**
   * Multiplex workspace control and interaction invalidations over one HTTP
   * connection while retaining an independent durable cursor for each domain.
   */
  streamWorkspaceLiveEvents(workspaceId: string, options: WorkspaceLiveStreamOptions = {}) {
    return streamWorkspaceLiveEvents(this.workspaceLiveStreamTransport(workspaceId), options);
  }

  workspaceLiveStreamTransport(workspaceId: string): WorkspaceLiveStreamTransport {
    return {
      openStream: async (controlAfter, interactionAfter, signal) =>
        await this.openWorkspaceLiveEventStream(workspaceId, {
          controlAfter,
          interactionAfter,
          ...(signal ? { signal } : {}),
        }),
    };
  }

  async openWorkspaceLiveEventStream(
    workspaceId: string,
    options: {
      controlAfter?: number;
      interactionAfter?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<ReadableStream<Uint8Array>> {
    const correlationId = crypto.randomUUID();
    const response = await this.fetchImpl(
      this.url(`/v1/workspaces/${workspaceId}/live-events/stream`, {
        controlAfter: String(options.controlAfter ?? 0),
        interactionAfter: String(options.interactionAfter ?? 0),
      }),
      {
        method: "GET",
        headers: {
          ...this.headers(correlationId),
          Accept: "text/event-stream",
        },
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    assertApiContractResponse(response, this.apiContractStrict);
    if (!response.ok) {
      throw await apiErrorFromResponse(response, {
        method: "GET",
        correlationId,
      });
    }
    if (!response.body) {
      throw new OpenGeniApiError(response.status, "SSE response did not include a readable body");
    }
    return response.body;
  }

  workspaceControlStreamTransport(workspaceId: string): WorkspaceControlStreamTransport {
    return {
      openStream: async (after, signal) =>
        await this.openWorkspaceControlEventStream(workspaceId, {
          after,
          ...(signal ? { signal } : {}),
        }),
    };
  }

  async openWorkspaceControlEventStream(
    workspaceId: string,
    options: { after?: number; signal?: AbortSignal } = {},
  ): Promise<ReadableStream<Uint8Array>> {
    const correlationId = crypto.randomUUID();
    const response = await this.fetchImpl(
      this.url(`/v1/workspaces/${workspaceId}/control-events/stream`, {
        after: String(options.after ?? 0),
      }),
      {
        method: "GET",
        headers: {
          ...this.headers(correlationId),
          Accept: "text/event-stream",
        },
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    assertApiContractResponse(response, this.apiContractStrict);
    if (!response.ok) {
      throw await apiErrorFromResponse(response, {
        method: "GET",
        correlationId,
      });
    }
    if (!response.body) {
      throw new OpenGeniApiError(response.status, "SSE response did not include a readable body");
    }
    return response.body;
  }

  streamWorkspaceInteractionRevisions(
    workspaceId: string,
    options: StreamSessionEventsOptions = {},
  ): AsyncGenerator<WorkspaceInteractionRevisionEvent, void, void> {
    return streamWorkspaceInteractionRevisions(
      this.workspaceInteractionRevisionStreamTransport(workspaceId),
      options,
    );
  }

  workspaceInteractionRevisionStreamTransport(
    workspaceId: string,
  ): WorkspaceInteractionRevisionStreamTransport {
    return {
      openStream: async (after, signal) =>
        await this.openWorkspaceInteractionRevisionStream(workspaceId, {
          after,
          ...(signal ? { signal } : {}),
        }),
    };
  }

  async openWorkspaceInteractionRevisionStream(
    workspaceId: string,
    options: { after?: number; signal?: AbortSignal } = {},
  ): Promise<ReadableStream<Uint8Array>> {
    const correlationId = crypto.randomUUID();
    const response = await this.fetchImpl(
      this.url(`/v1/workspaces/${workspaceId}/interaction-events/stream`, {
        after: String(options.after ?? 0),
      }),
      {
        method: "GET",
        headers: {
          ...this.headers(correlationId),
          Accept: "text/event-stream",
        },
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    assertApiContractResponse(response, this.apiContractStrict);
    if (!response.ok) {
      throw await apiErrorFromResponse(response, {
        method: "GET",
        correlationId,
      });
    }
    if (!response.body) {
      throw new OpenGeniApiError(response.status, "SSE response did not include a readable body");
    }
    return response.body;
  }
}

/** Workspaces, their settings and their members. @internal */
class WorkspacesApi extends WorkspaceEventsApi {
  /**
   * Every workspace the caller can read, in one request. It reads the
   * complete list rather than following pages: until the database grants the
   * bounded organization page (migration 1917), each organization page reads
   * the whole inventory, so paging the whole list would multiply that work.
   */
  async listWorkspaces(): Promise<Workspace[]> {
    return await this.requestJson<Workspace[]>("GET", "/v1/workspaces");
  }

  /**
   * One page of the caller's workspaces with a cursor for the next. An older
   * API answers with its complete list as a single page.
   */
  async listWorkspacesPage(options: WorkspaceListPageOptions = {}): Promise<WorkspaceListPage> {
    const query: Record<string, string> = { view: "page" };
    if (options.limit !== undefined) query.limit = String(options.limit);
    if (options.cursor !== undefined) query.cursor = options.cursor;
    return workspaceListPage(
      await this.requestJson<WorkspaceListPage | Workspace[]>(
        "GET",
        "/v1/workspaces",
        undefined,
        query,
      ),
      options.cursor,
    );
  }

  async createWorkspace(request: CreateWorkspaceRequest): Promise<Workspace> {
    return await this.requestJson<Workspace>("POST", "/v1/workspaces", request);
  }

  /**
   * Create an organization workspace once for a stable external tenant
   * identity, or return the existing workspace without overwriting it.
   */
  async ensureWorkspace(request: EnsureWorkspaceRequest): Promise<EnsureWorkspaceResponse> {
    return await this.requestJson<EnsureWorkspaceResponse>(
      "PUT",
      "/v1/workspaces/external",
      request,
    );
  }

  async getWorkspace(workspaceId: string): Promise<Workspace> {
    return await this.requestJson<Workspace>("GET", `/v1/workspaces/${workspaceId}`);
  }

  /** Read-time, secret-safe inventory of policy heads and visible workspace knowledge. */
  async getWorkspaceState(
    workspaceId: string,
    options: WorkspaceStateGetOptions = {},
  ): Promise<WorkspaceStateResponse> {
    const params = new URLSearchParams();
    if (options.attemptId) params.set("attemptId", options.attemptId);
    const query = params.size > 0 ? `?${params.toString()}` : "";
    return await this.requestJson<WorkspaceStateResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/workspace-state${query}`,
    );
  }

  /** Download the canonical, explicitly sanitized Workspace State export. */
  async exportWorkspaceState(
    workspaceId: string,
    options: WorkspaceStateGetOptions = {},
  ): Promise<WorkspaceStateExportResponse> {
    const params = new URLSearchParams();
    if (options.attemptId) params.set("attemptId", options.attemptId);
    const query = params.size > 0 ? `?${params.toString()}` : "";
    return await this.requestJson<WorkspaceStateExportResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/workspace-state/export${query}`,
    );
  }

  async updateWorkspace(workspaceId: string, request: UpdateWorkspaceRequest): Promise<Workspace> {
    return await this.requestJson<Workspace>("PATCH", `/v1/workspaces/${workspaceId}`, request);
  }

  /**
   * Delete a workspace and everything in it. Refused (409) for the account's
   * only workspace and while it still has a running session. Irreversible.
   */
  async deleteWorkspace(workspaceId: string): Promise<void> {
    await this.requestVoid("DELETE", `/v1/workspaces/${workspaceId}`);
  }

  /** The workspace's members (user + api_key subjects). */
  async listWorkspaceMembers(workspaceId: string): Promise<WorkspaceMember[]> {
    const response = await this.requestJson<ListWorkspaceMembersResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/members`,
    );
    return response.members;
  }

  /** Active organization members who can be added to this workspace. */
  async listWorkspaceMemberCandidates(workspaceId: string): Promise<WorkspaceMemberCandidate[]> {
    const response = await this.requestJson<ListWorkspaceMemberCandidatesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/member-candidates`,
    );
    return response.members;
  }

  /**
   * Add one active member selected from the workspace candidate inventory.
   */
  async addWorkspaceMember(
    workspaceId: string,
    request: AddWorkspaceMemberRequest,
  ): Promise<WorkspaceMember> {
    return await this.requestJson<WorkspaceMember>(
      "POST",
      `/v1/workspaces/${workspaceId}/members`,
      request,
    );
  }

  async updateWorkspaceMember(
    workspaceId: string,
    subjectId: string,
    request: UpdateWorkspaceMemberRequest,
  ): Promise<WorkspaceMember> {
    return await this.requestJson<WorkspaceMember>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/members/${encodeURIComponent(subjectId)}`,
      request,
    );
  }

  /**
   * Remove a member. Refused (409) for your own membership and for the last
   * member who can still manage the workspace.
   */
  async removeWorkspaceMember(workspaceId: string, subjectId: string): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/workspaces/${workspaceId}/members/${encodeURIComponent(subjectId)}`,
    );
  }

  /** Deep-merge a settings patch into the workspace (preserves unknown keys). */
  async updateWorkspaceSettings(
    workspaceId: string,
    request: UpdateWorkspaceSettingsRequest,
  ): Promise<Workspace> {
    return await this.requestJson<Workspace>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/settings`,
      request,
    );
  }

  /** The caller's own default placement for new chats ("Your default machine"). */
  async getMyDefaultExecutionTarget(workspaceId: string): Promise<MemberDefaultExecutionTarget> {
    return await this.requestJson<MemberDefaultExecutionTarget>(
      "GET",
      `/v1/workspaces/${workspaceId}/my-default-execution-target`,
    );
  }

  /** Saves the caller's own default placement; null follows the workspace default. */
  async setMyDefaultExecutionTarget(
    workspaceId: string,
    target: WorkspaceDefaultExecutionTarget | null,
  ): Promise<MemberDefaultExecutionTarget> {
    return await this.requestJson<MemberDefaultExecutionTarget>(
      "PUT",
      `/v1/workspaces/${workspaceId}/my-default-execution-target`,
      { target },
    );
  }
}

/**
 * The complete client. Each API area is a class in its own file here; the areas
 * extend one another in alphabetical order, so this class has every method.
 */
export class OpenGeniClient extends WorkspacesApi {
  private readonly responseClients = new Map<SessionResponseMode, this>();
  get toolGatewayMode(): "target" | "catalog" {
    return this.options.toolGatewayMode ?? "target";
  }
  /** Resource-oriented Browser/Computer facade over this exact authenticated client. */
  readonly interaction: OpenGeniInteractionClient;
  /** Dynamic typed tool facade backed by the canonical workspace gateway. */
  readonly tools: OpenGeniToolsFacade;

  constructor(options: OpenGeniClientOptions) {
    super(options);
    this.interaction = new OpenGeniInteractionClient(this);
    this.tools = createLazyToolsFacade(this);
  }

  /** Opt another client into compact session reads without changing existing readers. */
  withSessionResponse(mode: "chat"): ChatClient<this>;
  withSessionResponse(mode: "full"): this;
  withSessionResponse(mode: SessionResponseMode): this | ChatClient<this> {
    if (this.sessionResponse === mode) return this;
    const existing = this.responseClients.get(mode);
    if (existing) return existing;
    const client = this.withHeaders({});
    client.sessionResponse = mode;
    this.responseClients.set(mode, client);
    return client;
  }
}

function assertApiContractResponse(response: FetchResponse, strict: boolean): void {
  if (!strict) return;
  const actual = response.headers.get(OPENGENI_API_CONTRACT_HEADER);
  if (actual && actual !== OPENGENI_API_CONTRACT_REVISION) {
    throw new OpenGeniApiContractMismatchError(OPENGENI_API_CONTRACT_REVISION, actual);
  }
}

function isTranscribeAudioResponse(value: unknown): value is TranscribeAudioResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.text === "string" &&
    Array.isArray(record.languages) &&
    record.languages.every((language) => typeof language === "string")
  );
}

function filenameForAudioMimeType(mimeType: string): string {
  const bare = mimeType.trim().toLowerCase().split(";")[0] ?? "audio/webm";
  switch (bare) {
    case "audio/mp4":
    case "audio/m4a":
      return "audio.mp4";
    case "audio/ogg":
      return "audio.ogg";
    case "audio/mpeg":
    case "audio/mp3":
      return "audio.mp3";
    case "audio/wav":
    case "audio/x-wav":
      return "audio.wav";
    case "audio/webm":
    default:
      return "audio.webm";
  }
}

const API_ERROR_MAX_BYTES = 16 * 1024;

function requestAbortSignal(options: OpenGeniRequestOptions): {
  signal: AbortSignal | undefined;
  dispose: () => void;
} {
  const timeoutMs = options.timeoutMs ?? 0;
  if (timeoutMs <= 0) {
    return { signal: options.signal, dispose: () => undefined };
  }
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) {
    onCallerAbort();
  } else {
    options.signal?.addEventListener("abort", onCallerAbort, { once: true });
  }
  const timer = setTimeout(
    () => controller.abort(domException("Request timed out", "TimeoutError")),
    timeoutMs,
  );
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

async function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return await promise;
  if (signal.aborted) {
    throw signal.reason ?? domException("Request aborted", "AbortError");
  }
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? domException("Request aborted", "AbortError"));
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (cause) => {
        cleanup();
        reject(cause);
      },
    );
  });
}

/**
 * Servers without usage limits strip the unknown create field. A requested
 * limit that is not echoed back would silently run unlimited, so fail loudly.
 */
function assertSessionUsageLimitEcho(
  requested: number | null | undefined,
  created: CreateSessionResponse,
): void {
  if (requested === undefined || requested === null) return;
  if (created.usageLimit?.limitMicros === requested) return;
  throw new OpenGeniSessionUsageLimitUnsupportedError(
    `The session ${created.id} was created, but the server did not confirm its usage limit; it may not support usage limits. Set the limit with setSessionUsageLimit before sending work, or treat the task as unlimited.`,
    { sessionId: created.id },
  );
}

type ApiErrorRequestContext = {
  method: string;
  correlationId?: string | undefined;
};

async function apiErrorFromResponse(
  response: FetchResponse,
  context: ApiErrorRequestContext,
): Promise<OpenGeniApiError> {
  const body = await readBoundedJsonErrorBody(response);
  const ErrorType = allowanceExhaustedFields(body)
    ? OpenGeniAllowanceExhaustedError
    : sessionUsageLimitReachedFields(body)
      ? OpenGeniSessionUsageLimitReachedError
      : OpenGeniApiError;
  const error = new ErrorType(response.status, body, {
    correlationId: response.headers.get(OPENGENI_CORRELATION_HEADER) ?? context.correlationId,
    mutation: isMutationMethod(context.method),
  });
  return error.status >= 400 &&
    error.status < 500 &&
    (error.code === "SESSION_TENANCY_NOT_ACTIVATED" || error.code === "OPENGENI_SETUP_REQUIRED")
    ? new OpenGeniSetupError(error)
    : error;
}

async function assertJsonResponse(
  response: FetchResponse,
  context: ApiErrorRequestContext,
): Promise<void> {
  if (isJsonContentType(response.headers.get("content-type"))) return;
  await cancelResponseBody(response, "unexpected non-JSON API response");
  throw invalidApiResponseError("", {
    code: "upstream_unavailable",
    retryable: true,
    correlationId: response.headers.get(OPENGENI_CORRELATION_HEADER) ?? context.correlationId,
    outcomeUnknown: isMutationMethod(context.method),
    displayMessage: "The workspace is temporarily unavailable — retry.",
  });
}

async function readBoundedJsonErrorBody(response: FetchResponse): Promise<string> {
  if (!isJsonContentType(response.headers.get("content-type"))) {
    await cancelResponseBody(response, "discarding API error body");
    return "";
  }
  if (Number(response.headers.get("content-length")) > API_ERROR_MAX_BYTES) {
    await cancelResponseBody(response, "discarding API error body");
    return "";
  }
  try {
    return new TextDecoder().decode(
      await readBoundedResponseBytes(response, API_ERROR_MAX_BYTES, null),
    );
  } catch {
    return "";
  }
}

function isJsonContentType(value: string | null): boolean {
  return /^(application\/json|[^;]+\+json)\s*(;|$)/i.test(value ?? "");
}

function isMutationMethod(method: string): boolean {
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

function mutationTransportError(correlationId: string): OpenGeniApiError {
  return new OpenGeniApiError(0, "", {
    code: "network_error",
    retryable: true,
    correlationId,
    outcomeUnknown: true,
    mutation: true,
    displayMessage: "The request could not be confirmed — reconcile before retrying.",
  });
}

function assertBrowserFileUploadSecureContext(): void {
  const secureContext =
    typeof window !== "undefined"
      ? window.isSecureContext
      : typeof globalThis.isSecureContext === "boolean"
        ? globalThis.isSecureContext
        : undefined;
  // The framework-agnostic SDK also runs in Node, Bun, Deno, and edge
  // runtimes. Preserve their existing upload behavior; this typed HTTPS error
  // is only meaningful where the browser exposes a secure-context state.
  if (secureContext === undefined) return;
  if (!secureContext) {
    throw new OpenGeniSecureContextRequiredError("insecure_context");
  }
  if (
    typeof globalThis.crypto === "undefined" ||
    typeof globalThis.crypto.subtle?.digest !== "function"
  ) {
    throw new OpenGeniSecureContextRequiredError("web_crypto_unavailable");
  }
}

type FileUploadPayload =
  | { kind: "bytes"; body: Blob | ArrayBuffer | string; sizeBytes: number }
  | { kind: "source"; source: FileUploadSource; sizeBytes: number };

function isFileUploadSource(data: FileUploadData): data is FileUploadSource {
  return (
    typeof data === "object" &&
    data !== null &&
    !(data instanceof Blob) &&
    !(data instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(data) &&
    typeof (data as { send?: unknown }).send === "function"
  );
}

function fileUploadPayload(data: FileUploadData): FileUploadPayload {
  // A caller-sent source (for example a native upload from disk) is never
  // read here: the SDK opens and completes the upload around its PUT.
  if (isFileUploadSource(data)) {
    if (!Number.isSafeInteger(data.sizeBytes) || data.sizeBytes <= 0) {
      throw new Error("File upload size must be a positive whole number of bytes");
    }
    return { kind: "source", source: data, sizeBytes: data.sizeBytes };
  }
  // Snapshot mutable inputs before hashing so the digest always describes the
  // exact bytes later sent to object storage. Copy Uint8Array views into a
  // Blob so byte offsets/shared buffers can't leak surrounding bytes.
  const body =
    data instanceof Uint8Array
      ? new Blob([data.slice()])
      : data instanceof ArrayBuffer
        ? data.slice(0)
        : data;
  const sizeBytes =
    typeof body === "string"
      ? new TextEncoder().encode(body).byteLength
      : body instanceof Blob
        ? body.size
        : body.byteLength;
  return { kind: "bytes", body, sizeBytes };
}

/** The largest file the SDK hashes before upload (Web Crypto needs it whole). */
const FILE_UPLOAD_DIGEST_MAX_BYTES = 1024 ** 3;
/** Signed parts of one upload sent at once. */
const FILE_UPLOAD_PARTS_IN_FLIGHT = 4;
/** Tries per part before the upload fails. */
const FILE_UPLOAD_PART_ATTEMPTS = 3;
/** The first pause before a part is sent again; each later pause may be twice
 * as long, up to the maximum. Each pause is drawn at random below its bound,
 * so parts that failed together do not all come back at once. */
const FILE_UPLOAD_PART_RETRY_BASE_MS = 500;
const FILE_UPLOAD_PART_RETRY_MAX_MS = 8_000;

/** A part is sent again after a network failure, a timeout, or storage being
 * busy or failing (408, 429, 5xx). Other answers (an expired or refused
 * signature, say) would fail the same way again. */
function retryablePartFailure(error: unknown): boolean {
  if (!(error instanceof OpenGeniApiError)) return true;
  return error.status === 408 || error.status === 429 || error.status >= 500;
}

async function partRetryPause(attempt: number, signal: AbortSignal | undefined): Promise<void> {
  const boundMs = Math.min(
    FILE_UPLOAD_PART_RETRY_MAX_MS,
    FILE_UPLOAD_PART_RETRY_BASE_MS * 2 ** (attempt - 1),
  );
  const pauseMs = Math.random() * boundMs;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, pauseMs);
    signal?.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
  });
}

async function sha256ForUpload(body: Blob | ArrayBuffer | string): Promise<string> {
  const bytes =
    typeof body === "string"
      ? new TextEncoder().encode(body)
      : body instanceof Blob
        ? new Uint8Array(await body.arrayBuffer())
        : new Uint8Array(body);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

type ComputerFrameEvidenceMismatchReason =
  | "frame_session_mismatch"
  | "frame_target_mismatch"
  | "frame_media_mismatch"
  | "frame_digest_mismatch";

function computerFrameEvidenceMismatchReason(
  metadata: ReturnType<typeof decodeComputerFrameMetadataHeader>,
  expected: {
    computerSessionId: string;
    targetId: string;
    mediaType: "image/jpeg" | "image/png";
    sha256: string;
  },
): ComputerFrameEvidenceMismatchReason | null {
  if (metadata.computerSessionId !== expected.computerSessionId) {
    return "frame_session_mismatch";
  }
  if (metadata.targetId !== expected.targetId) return "frame_target_mismatch";
  if (metadata.mediaType !== expected.mediaType) return "frame_media_mismatch";
  if (metadata.sha256 !== expected.sha256) return "frame_digest_mismatch";
  return null;
}

async function cancelResponseBody(response: FetchResponse, reason: string): Promise<void> {
  await response.body?.cancel(reason).catch(() => undefined);
}

function assertRetainedWorkspaceArtifactReceipt(
  workspaceId: string,
  artifact: RetainedArtifactReference,
): void {
  if (
    !parseRetainedGeneratedImageReference(artifact, workspaceId) &&
    !parseRetainedWorkspaceFileReference(artifact, workspaceId)
  ) {
    throw invalidApiResponseError("retained workspace artifact receipt is invalid");
  }
}

function assertSafeArtifactDownloadUrl(value: FileDownloadUrlResponse): void {
  if (
    !value ||
    typeof value.url !== "string" ||
    typeof value.expiresAt !== "string" ||
    !Number.isFinite(Date.parse(value.expiresAt))
  ) {
    throw invalidApiResponseError("retained artifact download URL is invalid");
  }
  let parsed: URL;
  try {
    parsed = new URL(value.url);
  } catch {
    throw invalidApiResponseError("retained artifact download URL is invalid");
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw invalidApiResponseError("retained artifact download URL is unsafe");
  }
}

function assertSafeVideoArtifactPlaybackSource(
  value: VideoArtifactPlaybackSource,
  expectedArtifactId: string,
): void {
  if (
    !value ||
    value.schemaVersion !== 1 ||
    value.artifactId !== expectedArtifactId ||
    value.contentType !== "video/mp4" ||
    value.acceptRanges !== "bytes" ||
    !Number.isSafeInteger(value.sizeBytes) ||
    value.sizeBytes <= 0 ||
    value.sizeBytes > GENERATED_VIDEO_MAX_BYTES ||
    !/^[0-9a-f]{64}$/.test(value.sha256)
  ) {
    throw invalidApiResponseError("generated-video playback source is invalid");
  }
  assertSafeArtifactDownloadUrl({ url: value.url, expiresAt: value.expiresAt });
}

function parseBoundedContentLength(value: string | null): number | null {
  if (value === null) return null;
  if (!/^\d+$/.test(value)) {
    throw invalidApiResponseError("invalid retained artifact content-length");
  }
  const length = Number(value);
  if (!Number.isSafeInteger(length) || length > RETAINED_OUTPUT_MAX_PAGE_BYTES) {
    throw invalidApiResponseError("retained artifact response exceeds the SDK byte limit");
  }
  return length;
}

async function readBoundedResponseBytes(
  response: FetchResponse,
  maxBytes: number,
  expectedBytes: number | null,
): Promise<Uint8Array> {
  if (!response.body) {
    if (expectedBytes !== null && expectedBytes !== 0) {
      throw invalidApiResponseError("retained artifact response length mismatch");
    }
    return new Uint8Array();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader
          .cancel("retained artifact response exceeded the SDK byte limit")
          .catch(() => undefined);
        throw invalidApiResponseError("retained artifact response exceeds the SDK byte limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (expectedBytes !== null && totalBytes !== expectedBytes) {
    throw invalidApiResponseError("retained artifact response length mismatch");
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function siteDataPath(workspaceId: string, siteId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/published-artifacts/${encodeURIComponent(siteId)}`;
}

function sitePublicationPath(workspaceId: string, siteId: string): string {
  return `${siteDataPath(workspaceId, siteId)}/publication`;
}

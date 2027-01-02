import {
  codeSearchDeploymentPolicy,
  environmentsEncryptionKeyBytes,
  resolveBetterAuthVerificationSecrets,
  voiceSpokenStopDecisionModelSettings,
} from "@opengeni/config";
import { type ErrorCode, OPENGENI_CORRELATION_HEADER } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  type AppDependencies,
  configureBillingLegacyAccounts,
  createUserPresenceRecorder,
  deploymentPolicyPredecessorResolver,
  registerProductUsageMetricBaselines,
  requestBillingOrigin,
  GITHUB_WEBHOOK_PATH,
  resolveCatalogSettings,
  setGitHubAppBindingReader,
  setSetupReadinessMetricsSink,
} from "@opengeni/core";
import {
  createFfmpegTranscriptionSegmenter,
  createSpeechToTextDeployment,
  createTranscriptionService,
} from "@opengeni/core/transcription-service";
import {
  configureChildLifecycleNotices,
  configureCodeSearchDeploymentPolicy,
  configurePolicyPredecessorResolver,
  configureStoredCommandOutputRedaction,
  configureWorkspaceControlRequestLockTimeoutMs,
  reapExpiredManagedAuthSessionSets,
  reapManagedAuthIsolatedSessions,
  rlsContextForWorkspace,
  setConnectAttemptTransitionObserver,
  withBillingOriginOverride,
} from "@opengeni/db";
import {
  type DocumentServices,
  createDocumentServices,
  getDocumentForIndexing,
  indexDocumentNow,
} from "@opengeni/documents";
import { githubAppBotIdentityWarnings } from "@opengeni/github";
import {
  createObservability,
  errorCauseAttributes,
  errorCauseMessage,
  failureDiagnostic,
} from "@opengeni/observability";
import { createObjectStorage } from "@opengeni/storage";
import { configureSecretRedactionKey } from "@opengeni/vaults";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { compress } from "hono/compress";
import { HTTPException } from "hono/http-exception";
import { setAppSyncHooks } from "./app-packages/syncs";
import { APP_PACKAGE_SYNC_HOOKS } from "./app-sync/package-hooks";
import { adminStepUpGuard } from "./auth/admin-step-up";
import { startEntraSsoChecks } from "./auth/entra-sso-recheck";
import { createDatabaseFirstAccountSetupGate } from "./auth/first-account-setup";
import { createManagedAuth } from "./auth/managed-auth";
import {
  managedAuthCookieNames,
  resignRetiredManagedAuthCookies,
} from "./auth/managed-auth-secret-rotation";
import { createBetterAuthSessionAdapter } from "./auth/managed-auth-session-adapter";
import { createManagedEmailTransport } from "./auth/managed-email";
import { startManagedSignInNotificationDelivery } from "./auth/managed-sign-in-notifications";
import { createManagedAuthNewSignupsGate } from "./auth/new-signups-gate";
import {
  assertManagedEmailTransportMetadata,
  assertOrganizationUserSetupQueryTransportConfigured,
} from "./auth/organization-user-setup";
import { startBillingAutoTopUpMaintenance } from "./billing-auto-top-up-maintenance";
import { githubAppBoundReader } from "./github-access";
import { ApiHttpError } from "./http/api-error";
import { requireAccessKey } from "./http/auth";
import {
  CONSOLE_CONTENT_SECURITY_PATH,
  type ConsoleContentSecuritySources,
  consoleContentSecuritySources,
} from "./http/console-content-security";
import { appendVary, installCors } from "./http/cors-policy";
import { installFallbackHandlers } from "./http/fallback-handlers";
import { createLocalBrowserBoundary } from "./http/local-browser-boundary";
import {
  automationRunMetrics,
  publicListenerServesMetrics,
  registerPrometheusMetricsRoute,
} from "./http/metrics-listener";
import {
  READINESS_PROBE_TIMEOUT_MS,
  readinessCatalogCheck,
  readinessChecks,
  runReadinessChecks,
} from "./http/readiness";
import { registeredHandlerRoutePath } from "./http/registered-route-label";
import { apiRequestBodyLimitBytes, installApiRequestGuards } from "./http/request-guards";
import { installRequestCompletionLog } from "./http/request-log";
import { replaceTrustedClientAddressHeader } from "./http/request-source";
import { routeLabel } from "./http/route-labels";
import { observeConnectAttemptTransition } from "./integration-connect-metrics";
import { initializeInteractionRouteMetrics } from "./interaction-metrics";
import { registerConnectCallbackReturns } from "./integrations/connect-callback-return";
import { registerSlackInteractionRoutes } from "./integrations/slack-interactions/routes";
import { registerTeamsBotRoutes } from "./integrations/teams-bot/routes";
import { createVaultInteractionSecretsPort } from "./interaction-secrets-vault";
import { registerManagedAuthHandler } from "./managed-auth-handler";
import { isMcpOAuthProtocolPostRequest, registerMcpOAuthRoutes } from "./mcp-oauth";
import { isMcpOAuthResourcePath, mcpOAuthBearerToken } from "./http/oauth-paths";
import { callingWorkspaceContentFlowGuard } from "./mcp/workspace-content-flow";
import { createMessageNamedRepositoryResolver } from "./message-named-repositories";
import { createDecisionCallService } from "./model-calls/decisions";
import { createModelCallService } from "./model-calls/service";
import { registerAccountDeletionRoutes } from "./routes/account-deletion";
import { registerAgentCallRoutes } from "./routes/agent-calls";
import { registerAgentRoutes } from "./routes/agents";
import { registerAiProcessingConsentRoutes } from "./routes/ai-processing-consent";
import {
  isAnalyticsConsentReportRequest,
  registerAnalyticsConsentRoutes,
} from "./routes/analytics-consent";
import { registerAntigravityRoutes } from "./routes/antigravity";
import { registerCursorRoutes } from "./routes/cursor";
import { registerApiIntegrationRoutes } from "./routes/api-integrations";
import { registerApiKeyRoutes } from "./routes/api-keys";
import { registerAppAssetRoutes } from "./routes/app-assets";
import { registerAppPackageRoutes } from "./routes/app-packages";
import { registerAppServerRoutes } from "./routes/app-server";
import { registerAppSyncRoutes } from "./routes/app-sync";
import { registerAppTemplateRoutes } from "./routes/app-templates";
import { registerAppWebhookRoutes } from "./routes/app-webhooks";
import { registerAppearanceRoutes } from "./routes/appearance";
import { registerKeyboardShortcutRoutes } from "./routes/keyboard-shortcuts";
import { registerArtifactCatalogRoutes } from "./routes/artifact-catalog";
import { registerAutomationTemplateRoutes } from "./routes/automation-templates";
import { registerBillingRoutes } from "./routes/billing";
import { registerBotTemplateRoutes } from "./routes/bot-templates";
import { registerBrowserIdentityRoutes } from "./routes/browser-identities";
import { type BrowserHoldRenewal } from "./routes/browser-sessions/hold-renewal";
import { registerBrowserSessionRoutes } from "./routes/browser-sessions";
import { registerCanonicalHumanIdentityRoutes } from "./routes/canonical-human-identities";
import { registerCapabilityRoutes } from "./routes/capabilities";
import { registerCatalogAssetRoutes } from "./routes/catalog-assets";
import { registerChannelRoutes } from "./routes/channels";
import { registerChatCompletionRoutes } from "./routes/chat-completions";
import { registerClaudeSubscriptionAccountRoutes } from "./routes/claude-subscription-accounts";
import { registerClaudeSubscriptionOAuthRoutes } from "./routes/claude-subscription-oauth";
import { registerClientConfigRoute, reportVoiceInputPricingIssues } from "./routes/client-config";
import { isClientErrorReportRequest, registerClientErrorRoutes } from "./routes/client-errors";
import { registerCodexRoutes } from "./routes/codex";
import { registerCompanyBrainRoutes } from "./routes/company-brain";
import { registerCompanyProfileRoutes } from "./routes/company-profile";
import { registerComputerSessionRoutes } from "./routes/computer-sessions";
import { registerConnectRoutes } from "./routes/connect";
import { registerConnectionRoutes } from "./routes/connections";
import { registerConsoleRoutes } from "./routes/console";
import { registerConsoleSignInRoutes } from "./routes/console-sign-in";
import { registerCredentialProfileRoutes } from "./routes/credential-profiles";
import { registerDecisionRoutes } from "./routes/decisions";
import { registerDesktopDistributionRoutes } from "./routes/desktop-distribution";
import { registerDocumentRoutes } from "./routes/documents";
import { registerEditableArtifactRoutes } from "./routes/editable-artifacts";
import { registerEnrollmentRoutes } from "./routes/enrollments";
import { registerEntraSsoRoutes } from "./routes/entra-sso";
import { registerEventSourceRoutes } from "./routes/event-sources";
import { registerExternalIdentityLinkRoutes } from "./routes/external-identity-links";
import { registerFeedbackRoutes } from "./routes/feedback";
import { registerFileRoutes } from "./routes/files";
import { registerGitHubRoutes } from "./routes/github";
import { registerImageProxyRoutes } from "./routes/image-proxy";
import { registerDecisionCardRoutes } from "./routes/decision-cards";
import { registerInboxRoutes } from "./routes/inbox";
import { registerInsightsRoutes } from "./routes/insights";
import { registerInsightsUsageRoutes } from "./routes/insights-usage";
import { registerInstallRoutes } from "./routes/install";
import { registerIntegrationFacetRoutes } from "./routes/integration-facets";
import { registerInteractionResourceRoutes } from "./routes/interaction-resources";
import { registerKnowledgeRoutes } from "./routes/knowledge";
import { registerMachineRoutes } from "./routes/machines";
import { registerManagedAuthSessionSetRoutes } from "./routes/managed-auth-session-sets";
import { registerManagedOnboardingRoutes } from "./routes/managed-onboarding";
import { registerManagedPasskeyRoutes } from "./routes/managed-passkeys";
import { registerManagedSignInMethodRoutes } from "./routes/managed-sign-in-methods";
import { registerMemorySlackPublicationRoutes } from "./routes/memory-slack-publications";
import { registerModelAccountChoiceRoutes } from "./routes/model-account-choice";
import { registerModelAccountSettingsRoutes } from "./routes/model-account-settings";
import { registerModelConnectionAccessRoutes } from "./routes/model-connection-access";
import { registerModelPickerPreferencesRoutes } from "./routes/model-picker-preferences";
import { registerNangoRoutes } from "./routes/nango";
import { registerNativeAppAuthRoutes } from "./routes/native-app-auth";
import { registerOfficeWorkbookRoutes } from "./routes/office-workbooks";
import { registerOrganizationAgentRoutes } from "./routes/organization-agents";
import { registerOrganizationAnthropicApiKeyRoutes } from "./routes/organization-anthropic-api-keys";
import { registerOrganizationCompatibleModelEndpointRoutes } from "./routes/organization-compatible-model-endpoints";
import { registerOrganizationConnectorRoutes } from "./routes/organization-connectors";
import { registerOrganizationDeploymentModelPriceRoutes } from "./routes/organization-deployment-model-prices";
import { registerOrganizationInstructionPolicyRoutes } from "./routes/organization-instruction-policy";
import { registerOrganizationIntegrationPolicyRoutes } from "./routes/organization-integration-policy";
import { registerOrganizationIntegrationRoutes } from "./routes/organization-integrations";
import { registerOrganizationMcpRoute } from "./routes/organization-mcp";
import { registerOrganizationMcpConnectionRoutes } from "./routes/organization-mcp-connections";
import { registerOrganizationMembershipRoutes } from "./routes/organization-memberships";
import { registerOrganizationModelDefaultsRoutes } from "./routes/organization-model-defaults";
import { registerOrganizationModelProviderRoutes } from "./routes/organization-model-providers";
import { registerOrganizationRecoveryRoutes } from "./routes/organization-recovery";
import { registerOrganizationServiceAccountRoutes } from "./routes/organization-service-accounts";
import { registerOrganizationSessionRoutes } from "./routes/organization-sessions";
import { registerPersonalApiKeyRoutes } from "./routes/personal-api-keys";
import { registerPersonalGitHubRoutes } from "./routes/personal-github";
import {
  isPersonalGitHubGatewayRequest,
  registerPersonalGitHubGatewayRoutes,
} from "./routes/personal-github-gateway";
import {
  isPersonalGitHubGitBrokerRequest,
  registerPersonalGitHubGitBrokerRoutes,
} from "./routes/personal-github-git-broker";
import { registerPersonalInstructionRoutes } from "./routes/personal-instructions";
import { registerPluginRoutes } from "./routes/plugins";
import { registerPreferenceRegistryRoutes } from "./routes/preference-registry";
import { registerRecordingRoutes } from "./routes/recordings";
import { registerRigRoutes } from "./routes/rigs";
import { registerScheduledTaskRoutes } from "./routes/scheduled-tasks";
import { registerSecretRedactionRoutes } from "./routes/secret-redactions";
import { registerSessionAdminAccessRoutes } from "./routes/session-admin-access";
import { registerSessionArtifactAssociationRoutes } from "./routes/session-artifact-associations";
import { registerSessionAvatarImageRoutes } from "./routes/session-avatar-image";
import {
  isSessionHistoryImportRequest,
  registerSessionHistoryImportRoutes,
} from "./routes/session-history-imports";
import { registerSessionLinkPullRequestRoutes } from "./routes/session-link-pull-request";
import { registerSessionLinkRoutes } from "./routes/session-links";
import { registerSessionShareLinkRoutes } from "./routes/session-share-links";
import { registerSessionRoutes } from "./routes/sessions";
import { registerSidebarLayoutRoutes } from "./routes/sidebar-layout";
import { isSiteDataFileUploadRequest, registerSiteDataRoutes } from "./routes/site-data";
import { registerSitePublishingRoutes } from "./routes/site-publishing";
import { registerSiteRuntimeRoutes } from "./routes/site-runtime";
import { registerSiteSessionAccessRoutes } from "./routes/site-session-access";
import { registerSiteSqlRoutes } from "./routes/site-sql";
import { registerSkillRoutes } from "./routes/skills";
import { registerSlackAgentUpdateRoutes } from "./routes/slack-agent-updates";
import { registerSlackAgentRoutes } from "./routes/slack-agents";
import { registerSlackBotAccessRoutes } from "./routes/slack-bot-access";
import { registerSlackTaskPolicyRoutes } from "./routes/slack-task-policy";
import { registerSocialRoutes } from "./routes/social";
import { registerSubscriptionUsagePoolRoutes } from "./routes/subscription-usage-pool";
import { registerSuperGrokRoutes } from "./routes/supergrok";
import { registerTeamsBotReachRoutes } from "./routes/teams-bot-reach";
import { registerTranscriptionRoutes } from "./routes/transcriptions";
import { registerUsageAllowanceRoutes } from "./routes/usage-allowances";
import { registerUserResourceAuthorityRoutes } from "./routes/user-resource-authorities";
import { registerVaultProviderRoutes, vaultProviderRegistryFor } from "./routes/vault-providers";
import { registerVaultRoutes } from "./routes/vaults";
import { registerVideoGenerationRoutes } from "./routes/video-generation";
import { registerWorkspaceArtifactRoutes } from "./routes/workspace-artifacts";
import { registerWorkspaceAttentionRoutes } from "./routes/workspace-attention";
import { registerWorkspaceInstructionPolicyRoutes } from "./routes/workspace-instruction-policies";
import { registerWorkspaceIntegrationRoutes } from "./routes/workspace-integrations";
import { registerWorkspaceLearningRoutes } from "./routes/workspace-learning";
import { registerWorkspaceMcpRoute } from "./routes/workspace-mcp";
import { registerWorkspaceModelKeyPriceRoutes } from "./routes/workspace-model-key-prices";
import { registerWorkspaceModelProviderRoutes } from "./routes/workspace-model-providers";
import { registerWorkspaceStateRoutes } from "./routes/workspace-state";
import {
  registerCodemodeRoutes,
  registerWorkspaceToolGatewayRoutes,
} from "./routes/workspace-tool-gateway";
import { registerWorkspaceRoutes } from "./routes/workspaces";
import { API_INDEXING_WAIT, apiDocumentParserOptions } from "./document-reading";
import { createApiSandboxClient, makeResumeBoxById } from "./sandbox/access";
import { resolveSignedStateSecret } from "./signed-state-secret";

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
export { replaySessionEvents, sseSessionStream, sseWorkspaceControlStream } from "./http/sse";
export { API_MAX_REQUEST_BODY_BYTES } from "@opengeni/contracts";
export { appendVary } from "./http/cors-policy";
export { passCachedReadinessCheck } from "./http/readiness";
export * from "./http/request-errors";
export {
  apiRequestBodyLimitBytes,
  workspaceActorContextExempt,
  REFUSED_API_CONTRACT_REVISIONS,
  apiContractAdmission,
  isApiContractProtectedMutation,
} from "./http/request-guards";
export * from "./http/route-labels";
export { reportVoiceInputPricingIssues, clientAgentConfig } from "./routes/client-config";
export { resolveWorkspaceMcpRouteDeps } from "./routes/workspace-mcp";
export {
  configuredCodemodeSessionProxyTools,
  assertConfiguredCodemodeSessionProxyPath,
} from "./routes/workspace-tool-gateway";

const managedAuthReaperDatabases = new WeakSet<object>();

const MANAGED_AUTH_REAPER_INTERVAL_MS = 60_000;

export function createApp(deps: AppDependencies): Hono {
  return createAppComposition(deps).app;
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

  initializeInteractionRouteMetrics(observability);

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
    documentServices ??= createDocumentServices(deps.settings, {}, apiDocumentParserOptions());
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
        crypto.randomUUID(),
        { wait: API_INDEXING_WAIT, lastTry: true },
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
          answerMetrics: observability,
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
    spokenStopDecisions:
      deps.spokenStopDecisions === undefined
        ? createDecisionCallService({
            db: deps.db,
            settings: deps.settings,
            selectModel: voiceSpokenStopDecisionModelSettings,
            log: (message, attributes) => observability.error(message, attributes),
          })
        : deps.spokenStopDecisions,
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
    // The anonymous web beacons, the OAuth protocol posts, Site Data uploads
    // and GitHub App webhooks enforce their own limits on the streamed body;
    // the generic ceiling would buffer far more first.
    if (
      isClientErrorReportRequest(c.req.method, pathname) ||
      isAnalyticsConsentReportRequest(c.req.method, pathname) ||
      isMcpOAuthProtocolPostRequest(c.req.method, pathname) ||
      isSessionHistoryImportRequest(c.req.method, pathname) ||
      isSiteDataFileUploadRequest(c.req.method, pathname) ||
      (c.req.method === "POST" && pathname === GITHUB_WEBHOOK_PATH)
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

  registerKeyboardShortcutRoutes(app, routeDeps);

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
    const result = await runReadinessChecks(
      readinessChecks(deps, catalogReady),
      READINESS_PROBE_TIMEOUT_MS,
    );
    return c.json(result, result.ok ? 200 : 503);
  });

  app.get("/traffic-readyz", async (c) => {
    const { db } = readinessChecks(deps, catalogReady);
    const result = await runReadinessChecks({ db }, READINESS_PROBE_TIMEOUT_MS);
    return c.json(result, result.ok ? 200 : 503);
  });

  if (publicListenerServesMetrics(deps.settings)) {
    registerPrometheusMetricsRoute(
      app,
      observability,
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
  registerDecisionCardRoutes(app, routeDeps);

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
  registerCursorRoutes(app, routeDeps);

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

function boundedCorrelationId(value: string | undefined): string | null {
  if (!value || value.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(value)) return null;
  return value;
}

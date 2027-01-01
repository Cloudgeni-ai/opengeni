import {
  CLAUDE_CONNECTION_KINDS,
  type Settings,
  agentConfigDeploymentPolicy,
  azureOpenAIDeploymentIdentityAvailable,
  codeSearchDeploymentPolicy,
  configuredAllowedReasoningEfforts,
  cursorSubscriptionEnabledFor,
  orgAgentsEnabledForAccount,
  selectableFirstPartyMcpToolPolicy,
  voiceInputPricingIssues,
  sessionArchiveMaxIdleDays,
} from "@opengeni/config";
import {
  AGENT_CAPABILITY_IDS,
  type ClientAgentConfig,
  ClientConfig,
  type ClientSitesConfig,
  type DictationModelOption,
  OPENGENI_API_CONTRACT_REVISION,
  REGION_RESTRICTED,
  REGION_RESTRICTED_MESSAGE,
  TRANSCRIPTION_PROVIDER_SEGMENT_SECONDS,
  VOICE_INPUT_ACCEPTED_MIME_TYPES,
  WorkspaceVoiceInputSettings,
} from "@opengeni/contracts";
import { ManagedSignInProvider } from "@opengeni/contracts/managed-sign-in-methods";
import {
  type ApiRouteDeps,
  type AppDependencies,
  browserExtension,
  connectedSubscriptionsRefusedForOrigin,
  eventTriggersEnabled,
  hasPermission,
  inferenceFeatureAvailability,
  inferenceFeatureRegionRestricted,
  isWorkspaceModelAdmissible,
  ownModelFunding,
  requireAccessContext,
  requireAccessGrant,
  resolveCallerWorkspaceModelSelections,
  resolveCatalogSettings,
  resolveDefaultSessionModelForSelections,
  resolveWorkspaceCatalogSettings,
  resolveWorkspaceModelSelection,
  selectDefaultSessionModel,
  sessionUsageLimitsProducerEnabled,
  settingsWithInferenceResidency,
} from "@opengeni/core";
import {
  getWorkspaceSettings,
  loadWorkspaceModelCatalogInputs,
  readHeedeoSignupMode,
} from "@opengeni/db";
import type { DocumentServices } from "@opengeni/documents";
import type { Observability, createObservability } from "@opengeni/observability";
import { objectStorageMaxObjectBytes } from "@opengeni/storage";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { billingOriginForAccessGrant, withAccessGrantSessionRlsContext } from "../access-grant-rls";
import { managedSocialClientId } from "../auth/apple-sign-in";
import type { createDatabaseFirstAccountSetupGate } from "../auth/first-account-setup";
import { heedeoClientConfig, heedeoKeysConfigured } from "../auth/heedeo-signup";
import { managedAuthRequiresEmailVerification } from "../auth/managed-auth";
import type { createManagedAuthNewSignupsGate } from "../auth/new-signups-gate";
import { emailSignInChallengeRequired } from "../auth/signup-challenge";
import { projectClientModel, withRegionAvailability } from "../model-catalog";
import { configuredSitesDomain } from "../site-publishing/service";
import { managedPasskeySignUpOffered } from "./managed-passkeys";
import { managedPasskeySignInOffered } from "../auth/managed-passkeys";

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

export function registerClientConfigRoute(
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
    let callerSubjectId: string | undefined;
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
        callerSubjectId = grant.subjectId;
        await withAccessGrantSessionRlsContext(routeDeps, grant, async () => {
          const readModels = async () => {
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
                  (kind) =>
                    kind !== "claude_subscription" || deps.settings.claudeSubscriptionEnabled,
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
            const { settings } = await resolveWorkspaceCatalogSettings(deps.db, deps.settings, {
              accountId: grant.accountId,
              workspaceId,
              catalogInputs,
              deploymentCatalog: resolvedCatalog,
            });
            const [callerSelections, residency] = await Promise.all([
              resolveCallerWorkspaceModelSelections(
                deps.db,
                settings,
                { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
                { observeAvailability: true, catalogInputs },
              ),
              settingsWithInferenceResidency(deps.db, {
                accountId: grant.accountId,
                workspaceId,
                settings,
              }),
            ]);
            return { settings, callerSelections, residency };
          };
          const readWorkspaceSettings = async () => {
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
            return workspaceSettings;
          };
          // The grant is settled above, and none of these reads needs another's result.
          const [modelReads, billingOrigin, workspaceSettings] = await Promise.all([
            readModels(),
            billingOriginForAccessGrant(routeDeps, grant),
            readWorkspaceSettings(),
          ]);
          catalogSettings = modelReads.settings;
          selections = modelReads.callerSelections;
          requiredModelGeography = modelReads.residency.requiredModelGeography;
          if (connectedSubscriptionsRefusedForOrigin(deps.settings, billingOrigin)) {
            selections = selections.filter(
              ({ model }) => ownModelFunding(model) !== "subscription",
            );
          }
          if (!hasPermission(grant.permissions, "sessions:create")) {
            modelSelectionForbidden = true;
            selections = [];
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
        ...(cursorSubscriptionEnabledFor(deps.settings, callerSubjectId) &&
        deps.settings.productAccessMode === "managed"
          ? { cursorSubscriptionEnabled: true }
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
                maxIdleDays: sessionArchiveMaxIdleDays(deps.settings),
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

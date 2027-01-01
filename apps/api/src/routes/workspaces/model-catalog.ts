import {
  AI_GATEWAY_REALTIME_MODELS,
  AZURE_LIVE_REALTIME_MODELS,
  CLAUDE_CONNECTION_KINDS,
  CODEX_REALTIME_MODEL_ID,
  type ClaudeConnectionCatalog,
  ELEVENLABS_REALTIME_MODELS,
  OPENAI_LIVE_MODELS,
  SUPERGROK_REALTIME_MODEL_ID,
  type Settings,
  canonicalizeConfiguredModelId,
  claudeCodeEnabledFor,
  creditBillingActive,
  isAzureLiveRealtimeModel,
  openAiLiveRouteCapabilities,
  realtimeModelCapabilities,
  resolveFirstPartyDelegationVerificationSecrets,
  resolveOpenAiLiveModel,
  withDirectModelProviders,
  workspaceModelCompactionPolicy,
} from "@opengeni/config";
import {
  REGION_RESTRICTED,
  REGION_RESTRICTED_MESSAGE,
  UpdateWorkspaceModelPolicyRequest,
  WorkspaceModelCatalogResponse,
  WorkspaceModelPolicyResponse,
  WorkspaceRealtimeModelCatalogResponse,
  evaluateWorkspaceModelPolicy,
  resolveRealtimeVoiceSettings,
  resolveWorkspaceRealtimeDefaultModel,
  resolveWorkspaceRealtimeVoiceSettings,
} from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  checkOwnSubscriptionPlan,
  createRealtimeVoiceBilling,
  creditsDefaultSessionModel,
  deploymentRealtimeVoice,
  loadAntigravityModelIds,
  loadCoreRoutedClaudeCatalogReadiness,
  loadCoreRoutedXaiCatalogReadiness,
  loadCursorModelIds,
  loadWorkspaceClaudeSubscriptionReadiness,
  loadWorkspaceCodexCatalogReadiness,
  managedHumanClientForAccessContext,
  realtimeVoiceOfferProblem,
  realtimeVoiceRegionAllowed,
  realtimeVoiceVideoOffered,
  requireAccessContext,
  requireAccessGrant,
  requireWorkspaceSettingsGrant,
  resolveDefaultSessionModelForSelections,
  resolveWorkspaceCatalogSettings,
  resolveWorkspaceModelSelection,
  settingsWithInferenceResidency,
  withCoreRoutedXaiRestriction,
} from "@opengeni/core";
import {
  type WorkspaceCustomModelProviderKind,
  deleteWorkspaceModelPolicy,
  getBillingBalance,
  getOrganizationModelDefaults,
  getOrganizationModelProviderCatalogForWorkspace,
  getWorkspace,
  getWorkspaceConnectionModelRestrictions,
  getWorkspaceModelPolicy,
  getWorkspaceModelPolicyLayers,
  getWorkspaceSettings,
  listConnectionsMetadata,
  listOrganizationCompatibleEndpointsForWorkspace,
  listSubscriptionCoreCodexOperationCandidates,
  listWorkspaceProviderCustomModelsByKind,
  loadWorkspaceModelCatalogInputs,
  selfModelPickerPreferences,
  spendableCreditMicros,
  upsertWorkspaceModelPolicy,
  workspaceOpenAiLiveConnectionFromConnections,
  workspaceProviderApiKeyConnectionMetadataFromConnections,
} from "@opengeni/db";
import type { Hono } from "hono";
import { billingOriginForAccessGrant } from "../../access-grant-rls";
import {
  isNativeIosRequest,
  purchaseRefusalMessage,
} from "../../http/native-purchase-presentation";
import { parseRequestJson } from "../../http/request-body";
import { projectWorkspaceModelCatalog, withRegionAvailability } from "../../model-catalog";
import { ownSubscriptionPlanNeeded, withOwnSubscriptionPlan } from "../../own-subscription-plan";
import { elevenLabsKeyAvailable, realtimeVoiceOptions } from "../../realtime-websocket";
import { workspaceXaiOperationAvailable } from "../../xai-subscription-core";

export function canonicalWorkspacePolicyModelIds(
  settings: Settings,
  modelIds: string[] | null | undefined,
): string[] | null {
  if (modelIds === null || modelIds === undefined) {
    return null;
  }
  return [...new Set(modelIds.map((modelId) => canonicalizeConfiguredModelId(settings, modelId)))];
}

/**
 * Codex Live readiness: any shared core connection that could serve a
 * realtime operation here.
 */
async function workspaceCodexRealtimeReady(
  routeDeps: ApiRouteDeps,
  grant: { accountId: string; subjectId: string },
  workspaceId: string,
): Promise<boolean> {
  if (!routeDeps.settings.codexSubscriptionEnabled) return false;
  const candidates = await listSubscriptionCoreCodexOperationCandidates(routeDeps.db, {
    kind: "workspace",
    accountId: grant.accountId,
    workspaceId,
    subjectId: grant.subjectId,
  });
  return candidates.length > 0;
}

export function registerModelCatalogRoutes(app: Hono, deps: ApiRouteDeps): void {
  // Per-workspace model/provider availability policy (the HARD blocker over
  // which providers/models may serve a turn at all). Absent row reads as
  // unrestricted {null, null}. No Azure AD credential resolver is wired here,
  // so bearer/federated definitions intentionally fail closed as not ready.
  app.get("/v1/workspaces/:workspaceId/model-catalog", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    const resolvedCatalog = await deps.resolveCatalogSettings();
    const providerKinds: WorkspaceCustomModelProviderKind[] = [
      "vercel_gateway",
      "openrouter",
      "opper",
      ...CLAUDE_CONNECTION_KINDS.filter(
        (kind) =>
          kind !== "claude_subscription" || resolvedCatalog.settings.claudeSubscriptionEnabled,
      ),
    ];
    // Claude by its provider route: the shared core's projection (readiness
    // and both Claude model restrictions) once it has cut over, else legacy.
    const claudeCore = loadCoreRoutedClaudeCatalogReadiness(deps.db, resolvedCatalog.settings, {
      accountId: grant.accountId,
      workspaceId,
      subjectId: grant.subjectId,
    });
    // Reuse the core's one-invocation public metadata scope. Subscription
    // readiness and live provider discovery remain separate, fresh reads.
    const catalogInputs =
      typeof deps.db.transaction === "function" &&
      typeof (deps.db as typeof deps.db & { rollback?: unknown }).rollback !== "function"
        ? loadWorkspaceModelCatalogInputs(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            providerKinds,
            organizationProviderKinds: [...providerKinds, "openai", "azure_openai"],
          })
        : undefined;
    // Whether this organization's plan includes its own subscriptions, and if
    // not, the plan that does. A failed read marks nothing: admission still
    // refuses with Upgrade, so a hint is never worth failing the catalog.
    const ownSubscriptionPlan = ownSubscriptionPlanNeeded(
      deps.db,
      resolvedCatalog.settings,
      grant.accountId,
    ).catch(() => null);
    // The person's own picker choice; their organization's default applies
    // without one. Visibility only, so a failed read never fails the catalog.
    const human = managedHumanClientForAccessContext(await requireAccessContext(c, deps));
    const ownNewestModelVersionsOnly = human
      ? selfModelPickerPreferences(deps.db, human.authUserId)
          .then((preferences) => preferences.newestModelVersionsOnly)
          .catch(() => null)
      : Promise.resolve(null);
    const workspaceConnectionsRead = catalogInputs?.then((inputs) => inputs.workspaceConnections);
    // The original promise remains in the catalog batch. On failure the
    // restrictions keep their standalone read rather than mask its error.
    const restrictionMetadata = workspaceConnectionsRead?.catch(() => undefined);
    const [
      currentConnectionModelRestrictions,
      policy,
      codexCatalog,
      xaiCatalog,
      antigravityModelIds,
      cursorModelIds,
      claudePool,
      workspaceConnections,
      workspaceCustomModels,
      organizationProviders,
      workspace,
      organizationDefaults,
      creditBalance,
      organizationCompatibleEndpoints,
    ] = await Promise.all([
      claudeCore.then((core) =>
        getWorkspaceConnectionModelRestrictions(
          deps.db,
          workspaceId,
          grant.subjectId,
          undefined,
          core?.restrictions,
          restrictionMetadata,
        ),
      ),
      getWorkspaceModelPolicy(deps.db, workspaceId),
      // By the organization's Codex cutover row: legacy without one, the
      // shared core for the caller when enabled, not ready while disabled.
      loadWorkspaceCodexCatalogReadiness(
        deps.db,
        resolvedCatalog.settings,
        { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
        { activeSettings: deps.settings },
      ),
      // SuperGrok runs only on the shared core: its projection, or not
      // ready on any other route.
      loadCoreRoutedXaiCatalogReadiness(deps.db, deps.settings, {
        accountId: grant.accountId,
        workspaceId,
        subjectId: grant.subjectId,
      }).then(async (core) => ({
        core,
        active: core?.ready ?? false,
      })),
      loadAntigravityModelIds(deps.db, deps.settings, {
        accountId: grant.accountId,
        workspaceId,
        subjectId: grant.subjectId,
      }),
      loadCursorModelIds(deps.db, deps.settings, {
        accountId: grant.accountId,
        workspaceId,
        subjectId: grant.subjectId,
      }),
      // The route read above decides for both Claude readers (read once).
      claudeCore.then(
        async (core) =>
          await loadWorkspaceClaudeSubscriptionReadiness(
            deps.db,
            resolvedCatalog.settings,
            { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
            core,
          ),
      ),
      workspaceConnectionsRead ?? listConnectionsMetadata(deps.db, workspaceId, null),
      catalogInputs?.then((inputs) => inputs.workspaceCustomModels) ??
        listWorkspaceProviderCustomModelsByKind(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          providerKinds,
        }),
      catalogInputs?.then((inputs) => inputs.organizationProviders) ??
        getOrganizationModelProviderCatalogForWorkspace(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          // Organization Azure OpenAI has no workspace custom-model rail.
          providerKinds: [...providerKinds, "openai", "azure_openai"],
        }),
      getWorkspace(deps.db, workspaceId),
      getOrganizationModelDefaults(deps.db, grant.accountId),
      deps.settings.billingMode === "stripe"
        ? getBillingBalance(deps.db, grant.accountId)
        : Promise.resolve(undefined),
      // The organization's own OpenAI-compatible endpoints this workspace can use.
      catalogInputs?.then((inputs) => inputs.organizationCompatibleEndpoints) ??
        listOrganizationCompatibleEndpointsForWorkspace(deps.db, {
          accountId: grant.accountId,
          workspaceId,
        }),
    ]);
    const xaiSubscriptionActive = xaiCatalog.active;
    const connectionModelRestrictions = xaiCatalog.core
      ? withCoreRoutedXaiRestriction(currentConnectionModelRestrictions, xaiCatalog.core)
      : currentConnectionModelRestrictions;
    const claudeConnections: ClaudeConnectionCatalog = {};
    const workspaceClaudeConnections: ClaudeConnectionCatalog = {};
    const workspaceConnectionActive = (kind: WorkspaceCustomModelProviderKind) =>
      workspaceProviderApiKeyConnectionMetadataFromConnections(workspaceConnections, kind) !== null;
    for (const kind of CLAUDE_CONNECTION_KINDS) {
      if (kind === "claude_subscription" && !resolvedCatalog.settings.claudeSubscriptionEnabled)
        continue;
      claudeConnections[kind] = {
        active:
          kind === "claude_subscription"
            ? claudePool.organization
            : organizationProviders[kind].active,
        models: organizationProviders[kind].models,
      };
      workspaceClaudeConnections[kind] = {
        active:
          kind === "claude_subscription" ? claudePool.workspace : workspaceConnectionActive(kind),
        models: workspaceCustomModels[kind],
      };
    }
    const workspaceCatalogSettings = withDirectModelProviders(
      resolvedCatalog.settings,
      workspaceConnections,
    );
    const selections = resolveWorkspaceModelSelection({
      claudeConnections,
      workspaceClaudeConnections,
      connectionModelRestrictions,
      settings: workspaceCatalogSettings,
      policy,
      observations: codexCatalog.observations,
      codexSubscriptionActive: codexCatalog.active,
      xaiSubscriptionActive,
      antigravityModelIds,
      cursorModelIds,
      claudeCodeAvailable: claudeCodeEnabledFor(deps.settings, grant.subjectId),
      workspaceGatewayConnectionActive: workspaceConnectionActive("vercel_gateway"),
      workspaceGatewayCustomModels: workspaceCustomModels.vercel_gateway,
      workspaceOpenRouterConnectionActive: workspaceConnectionActive("openrouter"),
      workspaceOpenRouterCustomModels: workspaceCustomModels.openrouter,
      organizationGatewayConnectionActive: organizationProviders.vercel_gateway.active,
      organizationOpenRouterConnectionActive: organizationProviders.openrouter.active,
      organizationGatewayCustomModels: organizationProviders.vercel_gateway.models,
      organizationOpenRouterCustomModels: organizationProviders.openrouter.models,
      workspaceOpperConnectionActive: workspaceConnectionActive("opper"),
      workspaceOpperCustomModels: workspaceCustomModels.opper,
      organizationOpperConnectionActive: organizationProviders.opper.active,
      organizationOpperCustomModels: organizationProviders.opper.models,
      organizationDirect: {
        openai: {
          active: organizationProviders.openai?.active === true,
          models: organizationProviders.openai?.models ?? [],
        },
        azure_openai: {
          active: organizationProviders.azure_openai?.active === true,
          endpoint: organizationProviders.azure_openai?.endpoint ?? null,
          models: organizationProviders.azure_openai?.models ?? [],
        },
      },
      organizationCompatibleEndpoints,
    });
    // The same precedence the server applies when a new chat, API create, or
    // scheduled occurrence names no model; published so pickers show it.
    const workspaceSettings = workspace?.settings ?? {};
    const defaultSelection = await resolveDefaultSessionModelForSelections(deps.db, {
      settings: workspaceCatalogSettings,
      accountId: grant.accountId,
      workspaceSettings,
      selections,
      organizationDefaults,
      ...(creditBalance ? { creditBalance } : {}),
    });
    const { requiredModelGeography } = await settingsWithInferenceResidency(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      settings: workspaceCatalogSettings,
    });
    const catalog = projectWorkspaceModelCatalog(
      withRegionAvailability(selections, requiredModelGeography),
      {
        defaultSelection,
        creditsSelection: creditsDefaultSessionModel({
          settings: workspaceCatalogSettings,
          selections,
          workspaceSettings,
          organizationDefaults,
        }),
      },
    );
    // The organization's allowlist is a ceiling the workspace's own list can
    // only narrow; say per model where it rules one out (Allowed models).
    if (
      organizationDefaults.allowedProviders !== null ||
      organizationDefaults.allowedModels !== null
    ) {
      const providerByModel = new Map(
        selections.map((selection) => [selection.model.id, selection.model.providerId]),
      );
      for (const model of catalog.models) {
        model.organizationAllowed = evaluateWorkspaceModelPolicy(
          {
            allowedProviders: organizationDefaults.allowedProviders,
            allowedModels: organizationDefaults.allowedModels,
            includeNewerModels: organizationDefaults.includeNewerModels === true,
            allowCreditModels: true,
          },
          {
            providerId: providerByModel.get(model.id) ?? model.provider,
            modelId: model.id,
            chargesCredits: false,
            predecessorModelIds: model.newerVersionOf ?? [],
          },
        ).allowed;
      }
    }
    for (const model of catalog.models) {
      model.compactionPolicy = workspaceModelCompactionPolicy(
        workspaceCatalogSettings,
        {
          id: model.id,
          contextWindowTokens:
            model.executionLimits?.contextWindowTokens ?? model.contextWindowTokens,
          effectiveContextWindowTokens:
            model.executionLimits?.effectiveContextWindowTokens ?? undefined,
          autoCompactTokenLimit: model.executionLimits?.autoCompactTokenLimit ?? undefined,
        },
        workspaceSettings,
        organizationDefaults,
      );
    }
    if (creditBalance) {
      for (const model of catalog.models) {
        if (model.cost !== "credits") continue;
        model.creditFunding = creditBalance.promotionalCredits?.some(
          (credit) => credit.remainingMicros > 0 && credit.eligibleModelIds.includes(model.id),
        )
          ? "promotional"
          : spendableCreditMicros(creditBalance, model.id) > 0
            ? "general"
            : "unavailable";
      }
    }
    c.header("cache-control", "private, no-store");
    return c.json(
      WorkspaceModelCatalogResponse.parse({
        ...withOwnSubscriptionPlan(catalog, selections, await ownSubscriptionPlan),
        newestModelVersionsOnly:
          (await ownNewestModelVersionsOnly) ??
          organizationDefaults.newestModelVersionsOnly === true,
      }),
    );
  });
}

export function registerRealtimeModelCatalogRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.get("/v1/workspaces/:workspaceId/realtime-model-catalog", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    // One metadata read answers every workspace-key check below.
    const workspaceConnectionsRead = listConnectionsMetadata(deps.db, workspaceId, null);
    const [
      codexConnected,
      supergrokConnected,
      workspaceConnections,
      elevenLabsConnected,
      workspaceSettings,
      organizationDefaults,
      residencySettings,
      subscriptionAdmission,
      ios,
    ] = await Promise.all([
      workspaceCodexRealtimeReady(deps, grant, workspaceId),
      workspaceXaiOperationAvailable(deps.db, deps.settings, {
        accountId: grant.accountId,
        workspaceId,
        subjectId: grant.subjectId,
      }),
      workspaceConnectionsRead,
      elevenLabsKeyAvailable(
        deps.db,
        { accountId: grant.accountId, workspaceId },
        workspaceConnectionsRead,
      ),
      getWorkspaceSettings(deps.db, workspaceId),
      getOrganizationModelDefaults(deps.db, grant.accountId),
      settingsWithInferenceResidency(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        settings: deps.settings,
      }),
      billingOriginForAccessGrant(deps, grant).then((origin) =>
        checkOwnSubscriptionPlan(deps, grant.accountId, origin),
      ),
      isNativeIosRequest(c, deps),
    ]);
    const workspaceGatewayConnected =
      workspaceProviderApiKeyConnectionMetadataFromConnections(
        workspaceConnections,
        "vercel_gateway",
      ) !== null;
    const workspaceOpenAiLive = workspaceOpenAiLiveConnectionFromConnections(workspaceConnections);
    const availability = (
      credentialReady: boolean,
      credentialReason: string,
    ): { available: boolean; unavailableReason: string | null } => {
      return credentialReady
        ? { available: true, unavailableReason: null }
        : { available: false, unavailableReason: credentialReason };
    };
    const gatewayModels = Object.values(AI_GATEWAY_REALTIME_MODELS);
    const openAiLiveModels = Object.values(OPENAI_LIVE_MODELS);
    // Deployment-funded voice is listed only when this deployment can offer
    // it (configured, and priced while credits are enforced). Hosted GPT-Live
    // (on the OpenAI API or Azure) replaces the managed Gateway choices when
    // configured.
    const hostedGptLive = (id: string) =>
      isAzureLiveRealtimeModel(id) || resolveOpenAiLiveModel(id)?.funding === "deployment";
    const managedCandidates = [
      ...openAiLiveModels.map((model) => ({
        id: model.managedModelId,
        label: model.label,
        description: model.description,
      })),
      // Version 1 stays first where both are offered: apps built before 1.2
      // don't know its id and fall back to the first model listed.
      ...AZURE_LIVE_REALTIME_MODELS.map((model) => ({
        id: model.id,
        label: model.label,
        description: "Realtime voice with session delegation",
      })),
      ...gatewayModels.map((model) => ({
        id: model.managedModelId,
        label: model.label,
        description: model.description,
      })),
    ]
      .filter((model) => {
        const voice = deploymentRealtimeVoice(deps.settings, model.id);
        return voice !== null && realtimeVoiceOfferProblem(deps.settings, voice) === null;
      })
      .filter((model, _index, offered) =>
        offered.some((candidate) => hostedGptLive(candidate.id)) ? hostedGptLive(model.id) : true,
      );
    const realtimeVoiceBilling = createRealtimeVoiceBilling({
      db: deps.db,
      settings: deps.settings,
    });
    const [creditStanding, creditsDisabled] =
      managedCandidates.length > 0
        ? await Promise.all([
            realtimeVoiceBilling.creditStanding(grant.accountId),
            realtimeVoiceBilling.creditsDisabled(workspaceId),
          ])
        : (["none", false] as const);
    const hasCredits = creditStanding === "spendable";
    const offeredModels = [
      ...managedCandidates.map((model, index) => ({
        ...model,
        provider: "OpenGeni" as const,
        ...(creditsDisabled
          ? {
              available: false,
              unavailableReason: "Credits are turned off in this workspace",
              unavailableCode: "credits_disabled",
            }
          : hasCredits
            ? { available: true, unavailableReason: null, unavailableCode: null }
            : {
                available: false,
                unavailableReason: ios
                  ? "Live voice isn't available for this organization."
                  : creditStanding === "promotional_only"
                    ? "Promotional credits don't cover live voice. Add credits to use it."
                    : "Add credits to use live voice",
                unavailableCode: "insufficient_credits",
              }),
        recommended: index === 0,
      })),
      {
        id: CODEX_REALTIME_MODEL_ID,
        label: "Codex Live",
        provider: "Connected Codex" as const,
        description: "Deep session integration",
        ...availability(codexConnected, "Connect Codex to use this voice model"),
        ...(!subscriptionAdmission.allowed
          ? {
              available: false,
              unavailableReason: purchaseRefusalMessage(
                subscriptionAdmission.code,
                subscriptionAdmission.message,
                "live voice",
                ios,
              ),
              unavailableCode: subscriptionAdmission.code,
            }
          : {}),
        recommended: false,
      },
      {
        id: SUPERGROK_REALTIME_MODEL_ID,
        label: "Grok Voice Think Fast 2.0",
        provider: "Connected SuperGrok" as const,
        description: "Direct SuperGrok speech-to-speech",
        ...availability(supergrokConnected, "Connect SuperGrok to use this voice model"),
        ...(!subscriptionAdmission.allowed
          ? {
              available: false,
              unavailableReason: purchaseRefusalMessage(
                subscriptionAdmission.code,
                subscriptionAdmission.message,
                "live voice",
                ios,
              ),
              unavailableCode: subscriptionAdmission.code,
            }
          : {}),
        recommended: false,
      },
      ...Object.values(ELEVENLABS_REALTIME_MODELS).map((model) => ({
        id: model.modelId,
        label: model.label,
        provider: "Your ElevenLabs" as const,
        description: model.description,
        ...availability(elevenLabsConnected, "Connect an ElevenLabs key"),
        recommended: false,
      })),
      ...gatewayModels.map((model) => ({
        id: model.workspaceModelId,
        label: model.label,
        provider: "Your Gateway" as const,
        description: model.description,
        ...availability(workspaceGatewayConnected, "Connect a workspace AI Gateway key"),
        recommended: false,
      })),
      ...openAiLiveModels.map((model) => ({
        id: model.workspaceModelId,
        label: model.label,
        provider: "Your OpenAI" as const,
        description: model.description,
        ...availability(workspaceOpenAiLive !== null, "Connect an OpenAI live voice key"),
        recommended: false,
      })),
    ];
    // EU-only: a model whose route has no EU residency record is listed as
    // region_restricted, and nothing else is offered in its place.
    const models = offeredModels.map((model) =>
      realtimeVoiceRegionAllowed(residencySettings, model.id, {
        workspaceOpenAiLiveRegion: workspaceOpenAiLive?.region,
      })
        ? model
        : {
            ...model,
            available: false,
            unavailableReason: REGION_RESTRICTED_MESSAGE,
            unavailableCode: REGION_RESTRICTED,
            recommended: false,
          },
    );
    // Each model lists the voice settings its provider offers, with the
    // workspace's saved values for it and the organization's default, and
    // which model each of them chose to start voice conversations with.
    // Instant Connect and the pre-negotiated events channel, where the
    // model's route has them on the region it calls. Instant Connect also
    // needs the server's ticket-sealing secret.
    const ticketsSealable =
      resolveFirstPartyDelegationVerificationSecrets(deps.settings).length > 0;
    const realtimeConnectionFeatures = (modelId: string) => {
      const openAiLive = resolveOpenAiLiveModel(modelId);
      if (!openAiLive) return {};
      const region =
        openAiLive.funding === "deployment"
          ? deps.settings.openaiLiveRegion
          : (workspaceOpenAiLive?.region ?? "us");
      const route = openAiLiveRouteCapabilities(realtimeModelCapabilities(modelId), region);
      return {
        instantConnect: route.instantConnect && ticketsSealable,
        preNegotiatedDataChannel: route.preNegotiatedDataChannel,
      };
    };
    const workspaceDefaultModel = resolveWorkspaceRealtimeDefaultModel(workspaceSettings);
    const organizationDefaultModel = organizationDefaults.realtimeDefaultModel;
    const withVoiceSettings = models.map((model) => {
      const saved = resolveWorkspaceRealtimeVoiceSettings(workspaceSettings, model.id);
      const inherited = resolveRealtimeVoiceSettings(null, organizationDefaults, model.id);
      const capabilities = realtimeModelCapabilities(model.id);
      const connection = realtimeConnectionFeatures(model.id);
      return {
        ...model,
        incomingPreparation: model.id === "gpt-live-1-boulder-alpha",
        ...realtimeVoiceOptions(model.id),
        capabilities: {
          videoInput: realtimeVoiceVideoOffered(deps.settings, model.id),
          standby: capabilities.standby && deps.settings.openaiLiveStandbyIdleSeconds !== undefined,
          ...connection,
        },
        ...(saved ? { workspaceVoiceSettings: saved } : {}),
        ...(inherited ? { organizationVoiceSettings: inherited } : {}),
        ...(model.id === workspaceDefaultModel ? { workspaceDefault: true } : {}),
        ...(model.id === organizationDefaultModel ? { organizationDefault: true } : {}),
      };
    });
    c.header("cache-control", "private, no-store");
    return c.json(WorkspaceRealtimeModelCatalogResponse.parse({ models: withVoiceSettings }));
  });
}

export function registerModelPolicyRoutes(app: Hono, deps: ApiRouteDeps): void {
  // The policy the workspace runs with and where it comes from: its own
  // saved policy, else its organization's default, else no restriction.
  app.get("/v1/workspaces/:workspaceId/model-policy", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    return c.json(await workspaceModelPolicyResponse(deps, workspaceId));
  });

  // Remove the workspace's own policy so it follows the organization default.
  app.delete("/v1/workspaces/:workspaceId/model-policy", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireWorkspaceSettingsGrant(c, deps, workspaceId);
    await deleteWorkspaceModelPolicy(deps.db, { accountId: grant.accountId, workspaceId });
    return c.json(await workspaceModelPolicyResponse(deps, workspaceId));
  });

  // Full replace (PUT, not merge): null/omitted = unrestricted for that
  // dimension; an empty array is a valid explicit total block. The credit
  // switch is a workspace setting and never changes here. Settings access
  // admits workspace administrators and the verified Personal owner, without
  // widening membership or API-key delegation authority.
  app.put("/v1/workspaces/:workspaceId/model-policy", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireWorkspaceSettingsGrant(c, deps, workspaceId);
    const payload = await parseRequestJson(c, UpdateWorkspaceModelPolicyRequest);
    const catalog = await resolveWorkspaceCatalogSettings(deps.db, deps.settings, {
      accountId: grant.accountId,
      workspaceId,
    });
    const allowedModels = canonicalWorkspacePolicyModelIds(catalog.settings, payload.allowedModels);
    await upsertWorkspaceModelPolicy(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      allowedProviders: payload.allowedProviders ?? null,
      allowedModels,
      // Allowing every model clears the choice, so a later list saved by a
      // client that predates it starts exact. Otherwise an omitted choice
      // keeps the saved one: such a client never turns it off.
      includeNewerModels: allowedModels === null ? false : payload.includeNewerModels,
    });
    return c.json(await workspaceModelPolicyResponse(deps, workspaceId));
  });
}

async function workspaceModelPolicyResponse(
  deps: ApiRouteDeps,
  workspaceId: string,
): Promise<WorkspaceModelPolicyResponse> {
  const layers = await getWorkspaceModelPolicyLayers(deps.db, workspaceId);
  // The workspace's own list as saved (the form edits it); a model runs only
  // when both it and `organization` allow it.
  const effective = layers.workspace ?? layers.organization;
  return WorkspaceModelPolicyResponse.parse({
    allowedProviders: effective?.allowedProviders ?? null,
    allowedModels: effective?.allowedModels ?? null,
    includeNewerModels: effective?.includeNewerModels === true,
    source: layers.workspace ? "workspace" : layers.organization ? "organization" : "none",
    organization: layers.organization,
    allowCreditModels: layers.allowCreditModels,
    creditBilling: creditBillingActive(deps.settings),
  });
}

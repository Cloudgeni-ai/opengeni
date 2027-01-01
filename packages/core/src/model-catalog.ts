import { modelAllowedByConnections, type ConnectionModelRestrictions } from "@opengeni/db";
import {
  withDirectModelProviders,
  applyModelCatalogDocument,
  CLAUDE_CONNECTION_KINDS,
  claudeProviderId,
  withClaudeConnectionCatalog,
  type ClaudeConnectionCatalog,
  configuredGatewayWorkspaceProductModelIds,
  configuredGatewayOrganizationProductModelIds,
  configuredModels,
  isModelAvailableForNewSelection,
  modelSpendsCredits,
  policyPredecessorIdsForModel,
  configuredModelNotes,
  configuredOpenRouterWorkspaceProductModelIds,
  configuredOpenRouterOrganizationProductModelIds,
  configuredOpperWorkspaceProductModelIds,
  configuredOpperOrganizationProductModelIds,
  configuredProviders,
  validateModelCatalogSettings,
  withCodexCatalogProvider,
  withOrganizationGatewayCatalogProvider,
  withOrganizationOpenRouterCatalogProvider,
  withOrganizationOpperCatalogProvider,
  withWorkspaceGatewayCatalogProvider,
  withWorkspaceOpenRouterCatalogProvider,
  withWorkspaceOpperCatalogProvider,
  withXaiSubscriptionCatalogProvider,
  withAntigravitySubscriptionCatalogProvider,
  withCursorSubscriptionCatalogProvider,
  WORKSPACE_GATEWAY_MODEL_ID_PREFIX,
  WORKSPACE_OPENROUTER_MODEL_ID_PREFIX,
  WORKSPACE_OPENROUTER_PROVIDER_ID,
  ORGANIZATION_OPENROUTER_PROVIDER_ID,
  ORGANIZATION_GATEWAY_MODEL_ID_PREFIX,
  ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX,
  WORKSPACE_OPPER_MODEL_ID_PREFIX,
  WORKSPACE_OPPER_PROVIDER_ID,
  ORGANIZATION_OPPER_MODEL_ID_PREFIX,
  ORGANIZATION_OPPER_PROVIDER_ID,
  ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
  ORGANIZATION_OPENAI_PROVIDER_ID,
  organizationDirectModelIdPrefix,
  organizationDirectModelProviderOf,
  withOrganizationDirectCatalogProvider,
  withOrganizationCompatibleProviders,
  type OrganizationCompatibleEndpointOverlay,
  type OrganizationDirectModelProvider,
  type ConfiguredModel,
  type Settings,
} from "@opengeni/config";
import {
  directModelConnectionSpec,
  evaluateWorkspaceModelPolicy,
  type ModelAvailabilityV1,
  type ModelCredentialReadinessV1,
  type WorkspaceModelPolicyContract,
  type LatencyMode,
} from "@opengeni/contracts";
import {
  CLAUDE_SUBSCRIPTION_MODEL_ID_PREFIX,
  claudeSubscriptionUpstreamModelId,
  isClaudeCodeModelId,
  withoutClaudeCode,
} from "@opengeni/contracts/claude-subscription-model-ids";
import {
  loadWorkspaceModelCatalogInputs,
  getDeploymentModelCatalog,
  listWorkspaceProviderCustomModelsByKind,
  getWorkspaceProviderCustomModelForExecution,
  lockActiveWorkspaceProviderCustomModelForAdmission,
  getWorkspaceGatewayCustomModelForExecution,
  getWorkspaceOpenRouterCustomModelForExecution,
  getOrganizationModelProviderCustomModelForExecution,
  lockActiveOrganizationModelProviderCustomModelForAdmission,
  type Database,
  type OrganizationClaudeModelAdmissionAuthority,
  type WorkspaceCustomModelProviderKind,
  type WorkspaceGatewayCustomModel,
  type WorkspaceOpenRouterCustomModel,
} from "@opengeni/db";
import { SettingsDerivation } from "./settings-derivation";

// The rows are read again every time; only what follows from them is kept.
const codeModeModelNotes = new SettingsDerivation<Record<string, string>>();
const deploymentCatalogs = new SettingsDerivation<{
  settings: Settings;
  modelNotes: Record<string, string>;
}>();
const workspaceCatalogs = new SettingsDerivation<Settings>();

export type ResolvedCatalogSettings = {
  settings: Settings;
  source: "code" | "database";
  version: number | null;
  modelNotes: Record<string, string>;
};

/**
 * Curated workspace Gateway products and workspace-owned custom slugs share
 * one public prefix. Only the latter have a mutable catalog row whose active
 * generation must be rechecked at a fresh acceptance commit boundary.
 */
export function isWorkspaceGatewayCustomModelId(settings: Settings, modelId: string): boolean {
  return (
    modelId.startsWith(WORKSPACE_GATEWAY_MODEL_ID_PREFIX) &&
    !configuredGatewayWorkspaceProductModelIds(settings).includes(modelId)
  );
}

export function isWorkspaceOpenRouterCustomModelId(settings: Settings, modelId: string): boolean {
  return (
    modelId.startsWith(WORKSPACE_OPENROUTER_MODEL_ID_PREFIX) &&
    !configuredOpenRouterWorkspaceProductModelIds(settings).includes(modelId)
  );
}

export function isWorkspaceOpperCustomModelId(settings: Settings, modelId: string): boolean {
  return (
    modelId.startsWith(WORKSPACE_OPPER_MODEL_ID_PREFIX) &&
    !configuredOpperWorkspaceProductModelIds(settings).includes(modelId)
  );
}

/** Overlay the organization's own OpenAI and Azure OpenAI catalogs, secret-free. */
function withOrganizationDirectCatalogProviders(
  settings: Settings,
  providers: Partial<
    Record<
      OrganizationDirectModelProvider,
      {
        endpoint?: string | null | undefined;
        models: readonly { upstreamModelId: string; label?: string | null }[];
      }
    >
  >,
): Settings {
  let result = settings;
  for (const provider of ["openai", "azure_openai"] as const) {
    const entry = providers[provider];
    if (entry) result = withOrganizationDirectCatalogProvider(result, provider, entry);
  }
  return result;
}

export type WorkspaceCustomModelReference =
  | {
      scope: "workspace" | "organization";
      providerKind: "vercel_gateway" | "openrouter" | "anthropic" | "claude_subscription" | "opper";
      upstreamModelId: string;
    }
  | {
      // Organization OpenAI models and Azure deployments exist only at organization scope.
      scope: "organization";
      providerKind: OrganizationDirectModelProvider;
      upstreamModelId: string;
    };

export function workspaceCustomModelReference(
  settings: Settings,
  modelId: string,
): WorkspaceCustomModelReference | null {
  // A canonical `claude/` id names the model of whichever Claude list
  // offers it here (the workspace list first), as the catalog aliases it.
  if (modelId.startsWith(CLAUDE_SUBSCRIPTION_MODEL_ID_PREFIX)) {
    const upstreamModelId = claudeSubscriptionUpstreamModelId(withoutClaudeCode(modelId));
    if (upstreamModelId === null) return null;
    const owner = configuredModels(settings).find((model) => model.aliases.includes(modelId));
    return {
      scope:
        owner?.providerId === claudeProviderId("claude_subscription", "workspace")
          ? "workspace"
          : "organization",
      providerKind: "claude_subscription",
      upstreamModelId,
    };
  }
  modelId = withoutClaudeCode(modelId);
  for (const scope of ["workspace", "organization"] as const)
    for (const kind of CLAUDE_CONNECTION_KINDS) {
      const prefix = claudeProviderId(kind, scope) + "/";
      if (modelId.startsWith(prefix))
        return {
          scope,
          providerKind: kind,
          upstreamModelId: modelId.slice(prefix.length),
        };
    }
  if (isWorkspaceGatewayCustomModelId(settings, modelId)) {
    return {
      scope: "workspace",
      providerKind: "vercel_gateway",
      upstreamModelId: modelId.slice(WORKSPACE_GATEWAY_MODEL_ID_PREFIX.length),
    };
  }
  if (isWorkspaceOpenRouterCustomModelId(settings, modelId)) {
    return {
      scope: "workspace",
      providerKind: "openrouter",
      upstreamModelId: modelId.slice(WORKSPACE_OPENROUTER_MODEL_ID_PREFIX.length),
    };
  }
  if (isWorkspaceOpperCustomModelId(settings, modelId)) {
    return {
      scope: "workspace",
      providerKind: "opper",
      upstreamModelId: modelId.slice(WORKSPACE_OPPER_MODEL_ID_PREFIX.length),
    };
  }
  if (
    modelId.startsWith(ORGANIZATION_OPPER_MODEL_ID_PREFIX) &&
    !configuredOpperOrganizationProductModelIds(settings).includes(modelId)
  ) {
    return {
      scope: "organization",
      providerKind: "opper",
      upstreamModelId: modelId.slice(ORGANIZATION_OPPER_MODEL_ID_PREFIX.length),
    };
  }
  // Every organization OpenAI or Azure OpenAI model is an organization-curated
  // row; there are no deployment-configured products to skip.
  const directProvider = organizationDirectModelProviderOf(modelId);
  if (directProvider) {
    return {
      scope: "organization",
      providerKind: directProvider,
      upstreamModelId: modelId.slice(organizationDirectModelIdPrefix(directProvider).length),
    };
  }
  if (
    modelId.startsWith(ORGANIZATION_GATEWAY_MODEL_ID_PREFIX) &&
    !configuredGatewayOrganizationProductModelIds(settings).includes(modelId)
  ) {
    return {
      scope: "organization",
      providerKind: "vercel_gateway",
      upstreamModelId: modelId.slice(ORGANIZATION_GATEWAY_MODEL_ID_PREFIX.length),
    };
  }
  if (
    modelId.startsWith(ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX) &&
    !configuredOpenRouterOrganizationProductModelIds(settings).includes(modelId)
  ) {
    return {
      scope: "organization",
      providerKind: "openrouter",
      upstreamModelId: modelId.slice(ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX.length),
    };
  }
  return null;
}

export function isWorkspaceCustomModelId(settings: Settings, modelId: string): boolean {
  return workspaceCustomModelReference(settings, modelId) !== null;
}

/**
 * The upstream model a retained product model id names in one scope's
 * Claude list: its own legacy form, or the canonical `claude/` form, which
 * either list may define. Null for any other id.
 */
export function retainedClaudeUpstreamModelId(
  productModelId: string | null | undefined,
  kind: (typeof CLAUDE_CONNECTION_KINDS)[number],
  scope: "workspace" | "organization",
): string | null {
  if (!productModelId) return null;
  productModelId = withoutClaudeCode(productModelId);
  const prefix = claudeProviderId(kind, scope) + "/";
  if (productModelId.startsWith(prefix)) return productModelId.slice(prefix.length) || null;
  return kind === "claude_subscription" &&
    productModelId.startsWith(CLAUDE_SUBSCRIPTION_MODEL_ID_PREFIX)
    ? claudeSubscriptionUpstreamModelId(productModelId)
    : null;
}

export async function lockActiveCustomModelForAdmission(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    reference: WorkspaceCustomModelReference;
    /**
     * The accepted Claude authority this admission re-reads. Every caller
     * states it: an organization Claude model is never admitted without it,
     * so an omitted value would refuse that model silently.
     */
    claudeAuthority: OrganizationClaudeModelAdmissionAuthority | null;
  },
): Promise<boolean> {
  if (input.reference.scope === "organization") {
    return Boolean(
      await lockActiveOrganizationModelProviderCustomModelForAdmission(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        providerKind: input.reference.providerKind,
        ...(input.claudeAuthority ? { claudeAuthority: input.claudeAuthority } : {}),
        upstreamModelId: input.reference.upstreamModelId,
      }),
    );
  }
  return Boolean(
    await lockActiveWorkspaceProviderCustomModelForAdmission(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      providerKind: input.reference.providerKind,
      upstreamModelId: input.reference.upstreamModelId,
    }),
  );
}

/**
 * Resolve the deployment catalog without making synchronous env settings read
 * Postgres. Database mode fails closed when the singleton is absent or invalid;
 * code mode preserves the already-validated env catalog.
 */
export async function resolveCatalogSettings(
  db: Database,
  envSettings: Settings,
): Promise<ResolvedCatalogSettings> {
  if (envSettings.modelCatalogSource === "code") {
    const modelNotes = codeModeModelNotes.derive(envSettings, null, () => {
      validateModelCatalogSettings(envSettings);
      return configuredModelNotes(envSettings);
    });
    return { settings: envSettings, source: "code", version: null, modelNotes: { ...modelNotes } };
  }

  const row = await getDeploymentModelCatalog(db);
  if (!row) {
    throw new Error("database model catalog source is configured but the singleton row is missing");
  }
  const { settings, modelNotes } = deploymentCatalogs.derive(envSettings, row.document, () => {
    const applied = applyModelCatalogDocument(envSettings, row.document);
    validateModelCatalogSettings(applied);
    return { settings: applied, modelNotes: configuredModelNotes(applied) };
  });
  return {
    settings: { ...settings },
    source: "database",
    version: row.version,
    modelNotes: { ...modelNotes },
  };
}

const POLICY_PREDECESSOR_CATALOG_TTL_MS = 30_000;

/**
 * Catalog predecessors for the model-policy checks inside the database layer
 * (subscription placement and funding), read from the deployment catalog with
 * the subscription overlays. The catalog is re-read at most every 30 seconds,
 * so a catalog update reaches these checks as it reaches the rest of the
 * process. Install it with `configurePolicyPredecessorResolver`; a catalog
 * that can't be read gives no predecessors, so those checks match exact ids.
 *
 * A caller holding a transaction passes it: on a miss the catalog is read
 * through that transaction (in a savepoint, so a failed read can't abort
 * it), never through another pool connection and never by waiting on a read
 * another caller started. A full pool can't deadlock on the catalog.
 */
export function deploymentPolicyPredecessorResolver(
  db: Database,
  envSettings: Settings,
): (modelId: string, readDb?: Database) => Promise<readonly string[]> {
  let cached: { expiresAt: number; settings: Promise<Settings>; resolved?: Settings } | null = null;
  const read = async (from: Database) => {
    const resolved = await resolveCatalogSettings(from, envSettings);
    let overlay = resolved.settings;
    if (overlay.codexSubscriptionEnabled) overlay = withCodexCatalogProvider(overlay);
    if (overlay.supergrokSubscriptionEnabled) overlay = withXaiSubscriptionCatalogProvider(overlay);
    if (overlay.antigravitySubscriptionEnabled)
      overlay = withAntigravitySubscriptionCatalogProvider(overlay);
    return overlay;
  };
  const remember = (expiresAt: number, settings: Promise<Settings>) => {
    const entry: NonNullable<typeof cached> = { expiresAt, settings };
    settings.then(
      (value) => {
        entry.resolved = value;
      },
      () => {
        if (cached === entry) cached = null;
      },
    );
    cached = entry;
    return settings;
  };
  const catalog = async (readDb: Database | undefined) => {
    const now = Date.now();
    const fresh = cached && cached.expiresAt > now ? cached : null;
    if (!readDb) {
      return await (fresh?.settings ?? remember(now + POLICY_PREDECESSOR_CATALOG_TTL_MS, read(db)));
    }
    if (fresh?.resolved) return fresh.resolved;
    return await remember(
      now + POLICY_PREDECESSOR_CATALOG_TTL_MS,
      readDb.transaction(async (savepoint) => await read(savepoint as Database)),
    );
  };
  return async (modelId, readDb) => policyPredecessorIdsForModel(await catalog(readDb), modelId);
}

/**
 * Resolve the deployment catalog and add only the custom Gateway slugs owned by
 * one workspace. Use this at model-bearing workspace boundaries; public config
 * and deployment-operator surfaces must continue to use `resolveCatalogSettings`.
 */
export async function resolveWorkspaceCatalogSettings(
  db: Database,
  envSettings: Settings,
  input: {
    accountId: string;
    workspaceId: string;
    retainedProductModelId?: string | null;
    retainedProductModelIds?: readonly (string | null | undefined)[];
    /** This call's already loaded metadata for the exact workspace and provider set. */
    catalogInputs?: Awaited<ReturnType<typeof loadWorkspaceModelCatalogInputs>>;
    /** This invocation's deployment catalog, before workspace overlays. */
    deploymentCatalog?: ResolvedCatalogSettings;
  },
): Promise<ResolvedCatalogSettings> {
  // A few pure catalog tests inject the historical minimal DB port and mock the
  // workspace model helpers directly. Real/injected runtime databases always
  // expose transactions; keep that narrow test port compatible.
  const supportsOrganizationProviderReads =
    typeof (db as Database & { transaction?: unknown }).transaction === "function";
  // Response pages often contain many sessions using the same model. Retention
  // is a set of model identities, not one live catalog read per session row.
  // Preserve first-seen order and deduplicate the singular compatibility field
  // too; the result is local to this resolution, never reused across requests.
  const retainedProductModelIds = [
    ...new Set([...(input.retainedProductModelIds ?? []), input.retainedProductModelId]),
  ];
  const retainedGatewayUpstreamModelIds = retainedProductModelIds.flatMap((productModelId) =>
    productModelId?.startsWith(WORKSPACE_GATEWAY_MODEL_ID_PREFIX)
      ? [productModelId.slice(WORKSPACE_GATEWAY_MODEL_ID_PREFIX.length)]
      : [],
  );
  const retainedOpenRouterUpstreamModelIds = retainedProductModelIds.flatMap((productModelId) =>
    productModelId?.startsWith(WORKSPACE_OPENROUTER_MODEL_ID_PREFIX)
      ? [productModelId.slice(WORKSPACE_OPENROUTER_MODEL_ID_PREFIX.length)]
      : [],
  );
  const retainedOrganizationGatewayUpstreamModelIds = retainedProductModelIds.flatMap(
    (productModelId) =>
      productModelId?.startsWith(ORGANIZATION_GATEWAY_MODEL_ID_PREFIX)
        ? [productModelId.slice(ORGANIZATION_GATEWAY_MODEL_ID_PREFIX.length)]
        : [],
  );
  const retainedOrganizationOpenRouterUpstreamModelIds = retainedProductModelIds.flatMap(
    (productModelId) =>
      productModelId?.startsWith(ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX)
        ? [productModelId.slice(ORGANIZATION_OPENROUTER_MODEL_ID_PREFIX.length)]
        : [],
  );
  const retainedOpperUpstreamModelIds = retainedProductModelIds.flatMap((productModelId) =>
    productModelId?.startsWith(WORKSPACE_OPPER_MODEL_ID_PREFIX)
      ? [productModelId.slice(WORKSPACE_OPPER_MODEL_ID_PREFIX.length)]
      : [],
  );
  const retainedOrganizationOpperUpstreamModelIds = retainedProductModelIds.flatMap(
    (productModelId) =>
      productModelId?.startsWith(ORGANIZATION_OPPER_MODEL_ID_PREFIX)
        ? [productModelId.slice(ORGANIZATION_OPPER_MODEL_ID_PREFIX.length)]
        : [],
  );
  const retainedOrganizationDirectModels = [
    ...new Set(
      retainedProductModelIds.filter(
        (productModelId): productModelId is string =>
          organizationDirectModelProviderOf(productModelId) !== null,
      ),
    ),
  ].map((productModelId) => {
    const providerKind = organizationDirectModelProviderOf(productModelId)!;
    return {
      providerKind,
      upstreamModelId: productModelId.slice(organizationDirectModelIdPrefix(providerKind).length),
    };
  });
  // One scope for all public catalog families. The readers keep each provider's
  // filters, bound and overflow error. The Claude subscription flag is env-only (the catalog
  // document never changes it), so it decides the requested kinds up front.
  const workspaceCustomModelKinds: WorkspaceCustomModelProviderKind[] = [
    "vercel_gateway",
    "openrouter",
    "opper",
    ...(supportsOrganizationProviderReads
      ? CLAUDE_CONNECTION_KINDS.filter(
          (kind) => kind !== "claude_subscription" || envSettings.claudeSubscriptionEnabled,
        )
      : []),
  ];
  const publicCatalog = input.catalogInputs
    ? Promise.resolve(input.catalogInputs)
    : supportsOrganizationProviderReads
      ? loadWorkspaceModelCatalogInputs(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          providerKinds: workspaceCustomModelKinds,
          organizationProviderKinds: [
            "vercel_gateway",
            "openrouter",
            "opper",
            "openai",
            "azure_openai",
            ...CLAUDE_CONNECTION_KINDS,
          ],
        })
      : undefined;
  const [
    resolved,
    workspaceCustomModels,
    retainedGatewayCustomModels,
    retainedOpenRouterCustomModels,
    organizationProviders,
    retainedOrganizationGatewayCustomModels,
    retainedOrganizationOpenRouterCustomModels,
    directConnections,
    retainedOpperCustomModels,
    retainedOrganizationOpperCustomModels,
    retainedOrganizationDirectCustomModels,
    organizationCompatibleEndpoints,
  ] = await Promise.all([
    input.deploymentCatalog ?? resolveCatalogSettings(db, envSettings),
    publicCatalog?.then((catalog) => catalog.workspaceCustomModels) ??
      listWorkspaceProviderCustomModelsByKind(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        providerKinds: workspaceCustomModelKinds,
      }),
    Promise.all(
      [...new Set(retainedGatewayUpstreamModelIds)].map(
        async (upstreamModelId) =>
          await getWorkspaceGatewayCustomModelForExecution(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            upstreamModelId,
          }),
      ),
    ),
    Promise.all(
      [...new Set(retainedOpenRouterUpstreamModelIds)].map(
        async (upstreamModelId) =>
          await getWorkspaceOpenRouterCustomModelForExecution(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            upstreamModelId,
          }),
      ),
    ),
    publicCatalog?.then((catalog) => catalog.organizationProviders) ?? null,
    supportsOrganizationProviderReads
      ? Promise.all(
          [...new Set(retainedOrganizationGatewayUpstreamModelIds)].map(
            async (upstreamModelId) =>
              await getOrganizationModelProviderCustomModelForExecution(db, {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                providerKind: "vercel_gateway",
                upstreamModelId,
              }),
          ),
        )
      : Promise.resolve([]),
    supportsOrganizationProviderReads
      ? Promise.all(
          [...new Set(retainedOrganizationOpenRouterUpstreamModelIds)].map(
            async (upstreamModelId) =>
              await getOrganizationModelProviderCustomModelForExecution(db, {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                providerKind: "openrouter",
                upstreamModelId,
              }),
          ),
        )
      : Promise.resolve([]),
    publicCatalog?.then((catalog) => catalog.workspaceConnections) ?? Promise.resolve([]),
    Promise.all(
      [...new Set(retainedOpperUpstreamModelIds)].map(
        async (upstreamModelId) =>
          await getWorkspaceProviderCustomModelForExecution(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            providerKind: "opper",
            upstreamModelId,
          }),
      ),
    ),
    supportsOrganizationProviderReads
      ? Promise.all(
          [...new Set(retainedOrganizationOpperUpstreamModelIds)].map(
            async (upstreamModelId) =>
              await getOrganizationModelProviderCustomModelForExecution(db, {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                providerKind: "opper",
                upstreamModelId,
              }),
          ),
        )
      : Promise.resolve([]),
    supportsOrganizationProviderReads
      ? Promise.all(
          retainedOrganizationDirectModels.map(
            async ({ providerKind, upstreamModelId }) =>
              await getOrganizationModelProviderCustomModelForExecution(db, {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                providerKind,
                upstreamModelId,
              }),
          ),
        )
      : Promise.resolve([]),
    // The organization's own OpenAI-compatible endpoints this workspace can
    // use, read in the same scope as the other public catalog families.
    publicCatalog?.then((catalog) => catalog.organizationCompatibleEndpoints) ??
      Promise.resolve([]),
  ]);
  const includeRetainedModels = <T extends { upstreamModelId: string }>(
    activeModels: readonly T[],
    retainedModels: readonly (T | null)[],
  ): T[] => {
    const customModels = [...activeModels];
    const includedUpstreamModelIds = new Set(activeModels.map((model) => model.upstreamModelId));
    for (const retainedCustomModel of retainedModels) {
      if (
        retainedCustomModel &&
        !includedUpstreamModelIds.has(retainedCustomModel.upstreamModelId)
      ) {
        customModels.push(retainedCustomModel);
        includedUpstreamModelIds.add(retainedCustomModel.upstreamModelId);
      }
    }
    return customModels;
  };
  const gatewayCustomModels = includeRetainedModels(
    workspaceCustomModels.vercel_gateway as WorkspaceGatewayCustomModel[],
    retainedGatewayCustomModels,
  );
  const openRouterCustomModels = includeRetainedModels(
    workspaceCustomModels.openrouter as WorkspaceOpenRouterCustomModel[],
    retainedOpenRouterCustomModels,
  );
  const organizationGatewayModels = includeRetainedModels(
    organizationProviders?.vercel_gateway.models ?? [],
    retainedOrganizationGatewayCustomModels,
  );
  const organizationOpenRouterModels = includeRetainedModels(
    organizationProviders?.openrouter.models ?? [],
    retainedOrganizationOpenRouterCustomModels,
  );
  const opperCustomModels = includeRetainedModels(
    workspaceCustomModels.opper ?? [],
    retainedOpperCustomModels,
  );
  const organizationOpperModels = includeRetainedModels(
    organizationProviders?.opper.models ?? [],
    retainedOrganizationOpperCustomModels,
  );
  const organizationDirectModels = (provider: OrganizationDirectModelProvider) =>
    includeRetainedModels(
      organizationProviders?.[provider]?.models ?? [],
      retainedOrganizationDirectCustomModels.filter((model) => model?.providerKind === provider),
    );
  const claudeConnections: ClaudeConnectionCatalog = {};
  if (organizationProviders)
    for (const kind of CLAUDE_CONNECTION_KINDS) {
      const models = [...organizationProviders[kind].models];
      for (const productId of retainedProductModelIds) {
        const upstreamModelId = retainedClaudeUpstreamModelId(productId, kind, "organization");
        if (upstreamModelId !== null) {
          const retained = await getOrganizationModelProviderCustomModelForExecution(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            providerKind: kind,
            upstreamModelId,
          });
          if (retained && !models.some((model) => model.id === retained.id)) models.push(retained);
        }
      }
      claudeConnections[kind] = { models };
    }
  const workspaceClaudeConnections: ClaudeConnectionCatalog = {};
  if (supportsOrganizationProviderReads)
    for (const kind of CLAUDE_CONNECTION_KINDS) {
      if (kind === "claude_subscription" && !resolved.settings.claudeSubscriptionEnabled) continue;
      const models = [...workspaceCustomModels[kind]];
      for (const productId of retainedProductModelIds) {
        const upstreamModelId = retainedClaudeUpstreamModelId(productId, kind, "workspace");
        if (upstreamModelId === null) continue;
        const retained = await getWorkspaceProviderCustomModelForExecution(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          providerKind: kind,
          upstreamModelId,
        });
        if (retained && !models.some((model) => model.id === retained.id)) models.push(retained);
      }
      workspaceClaudeConnections[kind] = { models };
    }
  const overlay: WorkspaceCatalogOverlay = {
    organizationCompatibleEndpoints,
    gatewayCustomModels,
    openRouterCustomModels,
    organizationGatewayModels,
    organizationOpenRouterModels,
    opperCustomModels,
    organizationOpperModels,
    organizationDirect: {
      openai: { models: organizationDirectModels("openai") },
      azure_openai: {
        endpoint: organizationProviders?.azure_openai?.endpoint ?? null,
        models: organizationDirectModels("azure_openai"),
      },
    },
    claudeConnections,
    workspaceClaudeConnections,
    directConnections: directConnections.flatMap(directCatalogConnection),
  };
  const settings = workspaceCatalogs.derive(resolved.settings, overlay, () =>
    withWorkspaceCatalogOverlay(resolved.settings, overlay),
  );
  return { ...resolved, settings: { ...settings } };
}

/**
 * What the catalog takes from a connection, and nothing from one that isn't a
 * model key: each use of a connection is recorded on its row, and would
 * otherwise count as a changed catalog.
 */
function directCatalogConnection(
  connection: DirectCatalogConnection,
): WorkspaceCatalogOverlay["directConnections"] {
  if (!directModelConnectionSpec(connection)) return [];
  const { id, version, subjectId, kind, status, providerDomain, metadata, listPrice } = connection;
  return [{ id, version, subjectId, kind, status, providerDomain, metadata, listPrice }];
}

type DirectCatalogConnection = Parameters<typeof withDirectModelProviders>[1][number];

/** Everything a workspace and its organization add to the deployment catalog. */
type WorkspaceCatalogOverlay = {
  organizationCompatibleEndpoints: Parameters<typeof withOrganizationCompatibleProviders>[1];
  gatewayCustomModels: Parameters<typeof withWorkspaceGatewayCatalogProvider>[1];
  openRouterCustomModels: Parameters<typeof withWorkspaceOpenRouterCatalogProvider>[1];
  organizationGatewayModels: Parameters<typeof withOrganizationGatewayCatalogProvider>[1];
  organizationOpenRouterModels: Parameters<typeof withOrganizationOpenRouterCatalogProvider>[1];
  opperCustomModels: Parameters<typeof withWorkspaceOpperCatalogProvider>[1];
  organizationOpperModels: Parameters<typeof withOrganizationOpperCatalogProvider>[1];
  organizationDirect: Parameters<typeof withOrganizationDirectCatalogProviders>[1];
  claudeConnections: ClaudeConnectionCatalog;
  workspaceClaudeConnections: ClaudeConnectionCatalog;
  directConnections: Omit<DirectCatalogConnection, "apiKey">[];
};

/** Depends on its arguments alone, so equal arguments give equal settings. */
function withWorkspaceCatalogOverlay(
  deployment: Settings,
  overlay: WorkspaceCatalogOverlay,
): Settings {
  let settings = withOrganizationCompatibleProviders(
    deployment,
    overlay.organizationCompatibleEndpoints,
  );
  settings = withWorkspaceGatewayCatalogProvider(settings, overlay.gatewayCustomModels);
  settings = withWorkspaceOpenRouterCatalogProvider(settings, overlay.openRouterCustomModels);
  settings = withOrganizationGatewayCatalogProvider(settings, overlay.organizationGatewayModels);
  settings = withOrganizationOpenRouterCatalogProvider(
    settings,
    overlay.organizationOpenRouterModels,
  );
  settings = withWorkspaceOpperCatalogProvider(settings, overlay.opperCustomModels);
  settings = withOrganizationOpperCatalogProvider(settings, overlay.organizationOpperModels);
  settings = withOrganizationDirectCatalogProviders(settings, overlay.organizationDirect);
  settings = withClaudeConnectionCatalog(settings, overlay.claudeConnections);
  settings = withClaudeConnectionCatalog(settings, overlay.workspaceClaudeConnections, "workspace");
  return withDirectModelProviders(settings, overlay.directConnections);
}

export type ModelAvailabilityObservation = {
  status: "available" | "degraded" | "unavailable";
  reason: "not_entitled" | "provider_unhealthy" | null;
  checkedAt: string;
  /**
   * Speeds the model declares that no account serving this workspace offers
   * (for example Ultrafast on plans without it). Omitted when unknown.
   */
  unavailableLatencyModes?: readonly LatencyMode[];
};

/** How long a typed provider-health observation stays current. */
export const MODEL_AVAILABILITY_OBSERVATION_MAX_AGE_MS = 5 * 60_000;

export type WorkspaceModelSelectionInput = {
  connectionModelRestrictions?: ConnectionModelRestrictions;
  settings: Settings;
  policy: WorkspaceModelPolicyContract | null;
  codexSubscriptionActive: boolean;
  xaiSubscriptionActive?: boolean;
  /** Product ids admitted by this person's verified subscription and account policy. */
  antigravityModelIds?: readonly string[];
  cursorModelIds?: readonly string[];
  /** Whether this person may run Claude models through Claude Code. */
  claudeCodeAvailable?: boolean;
  workspaceGatewayConnectionActive?: boolean;
  workspaceOpenRouterConnectionActive?: boolean;
  workspaceOpperConnectionActive?: boolean;
  claudeConnections?: ClaudeConnectionCatalog;
  workspaceClaudeConnections?: ClaudeConnectionCatalog;
  organizationGatewayConnectionActive?: boolean;
  organizationOpenRouterConnectionActive?: boolean;
  organizationOpperConnectionActive?: boolean;
  workspaceGatewayCustomModels?: readonly {
    upstreamModelId: string;
    label?: string | null;
  }[];
  workspaceOpenRouterCustomModels?: readonly {
    upstreamModelId: string;
    label?: string | null;
  }[];
  organizationGatewayCustomModels?: readonly {
    upstreamModelId: string;
    label?: string | null;
  }[];
  organizationOpenRouterCustomModels?: readonly {
    upstreamModelId: string;
    label?: string | null;
  }[];
  workspaceOpperCustomModels?: readonly {
    upstreamModelId: string;
    label?: string | null;
  }[];
  organizationOpperCustomModels?: readonly {
    upstreamModelId: string;
    label?: string | null;
  }[];
  /**
   * Organization OpenAI and Azure OpenAI: readiness of each organization
   * connection, Azure's non-secret endpoint, and the curated models. A
   * provider is absent when the caller's settings already carry it (or the
   * organization has none).
   */
  organizationDirect?: Partial<
    Record<
      OrganizationDirectModelProvider,
      {
        active: boolean;
        endpoint?: string | null | undefined;
        models: readonly { upstreamModelId: string; label?: string | null }[];
      }
    >
  >;
  /**
   * The organization's own OpenAI-compatible endpoints this workspace can use
   * (only active ones), with their models. Absent when the caller's settings
   * already carry them.
   */
  organizationCompatibleEndpoints?: readonly OrganizationCompatibleEndpointOverlay[];
  observations?: Readonly<Record<string, ModelAvailabilityObservation>> | undefined;
  now?: Date | undefined;
  observationMaxAgeMs?: number | undefined;
};

export type WorkspaceModelSelection = {
  model: ConfiguredModel;
  credentialReadiness: ModelCredentialReadinessV1;
  policyAllowed: boolean;
  availability: ModelAvailabilityV1;
  /**
   * The older models on the same route this model is a newer version of,
   * nearest first (`policyPredecessorIdsForModel`). Omitted when none.
   */
  newerVersionOf?: readonly string[];
  /**
   * True when the policy allows this model only because a list that includes
   * newer versions names an older one. Derived defaults prefer models a list
   * names itself, so turning that switch on never changes a default.
   */
  allowedOnlyAsNewerVersion?: true;
  /** Declared speeds no account serving this workspace offers; see the observation. */
  unavailableLatencyModes?: readonly LatencyMode[];
};

function modelDefinitionRunnable(model: ConfiguredModel): boolean {
  return (
    model.capabilities.inputModalities.includes("text") &&
    model.capabilities.outputModalities.includes("text") &&
    model.capabilities.transports.sse.runnable
  );
}

/**
 * Stable fresh-selection admission, independent of transient provider-health
 * observations. Missing catalog membership is handled by the caller's lookup.
 * Uses the same credential readiness the catalog and pickers show, so a model
 * is admitted exactly when its credential is ready and policy allows it.
 */
export function isWorkspaceModelAdmissible(selection: WorkspaceModelSelection): boolean {
  if (!modelDefinitionRunnable(selection.model) || !selection.policyAllowed) return false;
  return selection.credentialReadiness.status === "ready";
}

function credentialReadinessFor(input: {
  model: ConfiguredModel;
  provider: ReturnType<typeof configuredProviders>[number] | undefined;
  codexSubscriptionActive: boolean;
  xaiSubscriptionActive: boolean;
  antigravitySubscriptionActive: boolean;
  cursorSubscriptionActive: boolean;
  workspaceGatewayConnectionActive: boolean;
  workspaceOpenRouterConnectionActive: boolean;
  workspaceOpperConnectionActive: boolean;
  claudeConnections?: ClaudeConnectionCatalog | undefined;
  workspaceClaudeConnections?: ClaudeConnectionCatalog | undefined;
  organizationGatewayConnectionActive: boolean;
  organizationOpenRouterConnectionActive: boolean;
  organizationOpperConnectionActive: boolean;
  organizationDirectConnectionActive: Partial<Record<OrganizationDirectModelProvider, boolean>>;
}): ModelCredentialReadinessV1 {
  const source = input.model.credentialSource;
  if (source.kind === "connected_subscription") {
    const active =
      source.provider === "antigravity"
        ? input.antigravitySubscriptionActive
        : source.provider === "cursor"
          ? input.cursorSubscriptionActive
          : source.provider === "xai"
            ? input.xaiSubscriptionActive
            : source.provider === "claude"
              ? (input.model.providerId === claudeProviderId("claude_subscription", "workspace")
                  ? input.workspaceClaudeConnections
                  : input.claudeConnections
                )?.claude_subscription?.active === true
              : input.codexSubscriptionActive;
    return active
      ? { status: "ready", reason: null, basis: "connection", checkedAt: null }
      : {
          status: "not_ready",
          reason: "needs_reauth",
          basis: "connection",
          checkedAt: null,
        };
  }
  if (source.kind === "workspace_connection") {
    const claudeKind = CLAUDE_CONNECTION_KINDS.find(
      (kind) => claudeProviderId(kind, "workspace") === input.model.providerId,
    );
    const connectionActive =
      input.provider?.kind === "direct-openai-workspace" ||
      input.provider?.kind === "direct-azure-workspace" ||
      input.provider?.kind === "direct-compatible-workspace"
        ? true
        : claudeKind
          ? input.workspaceClaudeConnections?.[claudeKind]?.active === true
          : input.model.providerId === WORKSPACE_OPENROUTER_PROVIDER_ID
            ? input.workspaceOpenRouterConnectionActive
            : input.model.providerId === WORKSPACE_OPPER_PROVIDER_ID
              ? input.workspaceOpperConnectionActive
              : input.workspaceGatewayConnectionActive;
    return connectionActive
      ? { status: "ready", reason: null, basis: "connection", checkedAt: null }
      : {
          status: "not_ready",
          reason: "needs_reauth",
          basis: "connection",
          checkedAt: null,
        };
  }
  if (source.kind === "organization_connection") {
    // An organization's own endpoint is in the catalog only while it is
    // active and reaches this workspace.
    if (input.provider?.kind === "direct-compatible-organization")
      return { status: "ready", reason: null, basis: "connection", checkedAt: null };
    const claudeKind = CLAUDE_CONNECTION_KINDS.find(
      (kind) => claudeProviderId(kind) === input.model.providerId,
    );
    const connectionActive = claudeKind
      ? input.claudeConnections?.[claudeKind]?.active === true
      : input.model.providerId === ORGANIZATION_OPENROUTER_PROVIDER_ID
        ? input.organizationOpenRouterConnectionActive
        : input.model.providerId === ORGANIZATION_OPPER_PROVIDER_ID
          ? input.organizationOpperConnectionActive
          : input.model.providerId === ORGANIZATION_OPENAI_PROVIDER_ID
            ? input.organizationDirectConnectionActive.openai === true
            : input.model.providerId === ORGANIZATION_AZURE_OPENAI_PROVIDER_ID
              ? input.organizationDirectConnectionActive.azure_openai === true
              : input.organizationGatewayConnectionActive;
    return connectionActive
      ? { status: "ready", reason: null, basis: "connection", checkedAt: null }
      : {
          status: "not_ready",
          reason: "needs_reauth",
          basis: "connection",
          checkedAt: null,
        };
  }
  const mechanism = source.mechanism;
  switch (mechanism) {
    case "api_key":
      return input.provider?.apiKey
        ? { status: "ready", reason: null, basis: "configuration", checkedAt: null }
        : {
            status: "not_ready",
            reason: "missing_credential",
            basis: "configuration",
            checkedAt: null,
          };
    case "none":
    // Deployment identities (Amazon Bedrock IAM, Azure AD/managed identity):
    // settings validation requires their configuration at startup and the
    // runtime acquires the credential per request, so a broken identity fails
    // that turn with the provider's error instead of hiding the model.
    case "aws_iam":
    case "azure_ad_bearer":
      return { status: "ready", reason: null, basis: "configuration", checkedAt: null };
    default: {
      // A new mechanism must choose its readiness here.
      const unhandled: never = mechanism;
      throw new Error(`Unhandled deployment credential mechanism: ${String(unhandled)}`);
    }
  }
}

function isXaiGrokModel(model: ConfiguredModel): boolean {
  return model.providerId === "xai" && model.id.startsWith("xai/grok-");
}

function observationTimestamp(observation: ModelAvailabilityObservation | undefined): {
  checkedAt: string | null;
  checkedAtMs: number | null;
} {
  if (!observation || typeof observation.checkedAt !== "string") {
    return { checkedAt: null, checkedAtMs: null };
  }
  const checkedAtMs = Date.parse(observation.checkedAt);
  if (!Number.isFinite(checkedAtMs)) {
    return { checkedAt: null, checkedAtMs: null };
  }
  return { checkedAt: new Date(checkedAtMs).toISOString(), checkedAtMs };
}

function xaiGrokAvailabilityFor(input: {
  observation: ModelAvailabilityObservation | undefined;
  nowMs: number;
  maxAgeMs: number;
}): ModelAvailabilityV1 {
  const { checkedAt, checkedAtMs } = observationTimestamp(input.observation);
  const freshSuccessfulObservation =
    input.observation?.status === "available" &&
    input.observation.reason === null &&
    checkedAtMs !== null &&
    checkedAtMs <= input.nowMs &&
    input.nowMs - checkedAtMs <= input.maxAgeMs;

  if (freshSuccessfulObservation) {
    return {
      status: "available",
      selectable: true,
      reason: null,
      checkedAt,
    };
  }

  return {
    status: "unavailable",
    selectable: false,
    reason:
      input.observation?.status === "unavailable"
        ? (input.observation.reason ?? "provider_unhealthy")
        : "provider_unhealthy",
    checkedAt,
  };
}

function availabilityFor(input: {
  model: ConfiguredModel;
  credentialReadiness: ModelCredentialReadinessV1;
  policyAllowed: boolean;
  /** Blocked only because the workspace turned Opengeni credits off. */
  creditsDisabled?: boolean;
  observation?: ModelAvailabilityObservation | undefined;
  nowMs: number;
  maxAgeMs: number;
}): ModelAvailabilityV1 {
  if (!modelDefinitionRunnable(input.model)) {
    return {
      status: "unavailable",
      selectable: false,
      reason: "unsupported",
      checkedAt: null,
    };
  }
  if (input.credentialReadiness.status !== "ready") {
    return {
      status: "unavailable",
      selectable: false,
      reason:
        input.credentialReadiness.reason === "missing_credential"
          ? "missing_credential"
          : input.credentialReadiness.reason === "needs_reauth"
            ? "needs_reauth"
            : "credential_not_ready",
      checkedAt: input.credentialReadiness.checkedAt,
    };
  }
  if (!input.policyAllowed) {
    return {
      status: "unavailable",
      selectable: false,
      reason: input.creditsDisabled ? "credits_disabled" : "policy_blocked",
      checkedAt: null,
    };
  }
  if (isXaiGrokModel(input.model)) {
    return xaiGrokAvailabilityFor({
      observation: input.observation,
      nowMs: input.nowMs,
      maxAgeMs: input.maxAgeMs,
    });
  }
  if (!input.observation) {
    return { status: "unknown", selectable: true, reason: null, checkedAt: null };
  }
  if (input.observation.status === "unavailable") {
    return {
      status: "unavailable",
      selectable: false,
      reason: input.observation.reason ?? "provider_unhealthy",
      checkedAt: input.observation.checkedAt,
    };
  }
  return {
    status: input.observation.status,
    selectable: true,
    reason: null,
    checkedAt: input.observation.checkedAt,
  };
}

/**
 * One shared picker/tool decision. Catalog membership, credential readiness,
 * workspace policy, and optional provider-health observations are evaluated in
 * configured catalog order so every consumer exposes the same selectable set.
 */
export function resolveWorkspaceModelSelection(
  input: WorkspaceModelSelectionInput,
): WorkspaceModelSelection[] {
  const codexSettings = input.settings.codexSubscriptionEnabled
    ? withCodexCatalogProvider(input.settings)
    : input.settings;
  const xaiSettings = input.settings.supergrokSubscriptionEnabled
    ? withXaiSubscriptionCatalogProvider(codexSettings)
    : codexSettings;
  const subscriptionSettings = withCursorSubscriptionCatalogProvider(
    withAntigravitySubscriptionCatalogProvider(xaiSettings, input.antigravityModelIds ?? []),
    input.cursorModelIds ?? [],
  );
  const directCatalogSettings = (settings: Settings) => {
    const direct = withOrganizationDirectCatalogProviders(settings, input.organizationDirect ?? {});
    return input.organizationCompatibleEndpoints
      ? withOrganizationCompatibleProviders(direct, input.organizationCompatibleEndpoints)
      : direct;
  };
  const catalogSettings = withClaudeConnectionCatalog(
    withClaudeConnectionCatalog(
      directCatalogSettings(
        withOrganizationOpperCatalogProvider(
          withWorkspaceOpperCatalogProvider(
            withOrganizationOpenRouterCatalogProvider(
              withOrganizationGatewayCatalogProvider(
                withWorkspaceOpenRouterCatalogProvider(
                  withWorkspaceGatewayCatalogProvider(
                    subscriptionSettings,
                    input.workspaceGatewayCustomModels ?? [],
                  ),
                  input.workspaceOpenRouterCustomModels ?? [],
                ),
                input.organizationGatewayCustomModels ?? [],
              ),
              input.organizationOpenRouterCustomModels ?? [],
            ),
            input.workspaceOpperCustomModels ?? [],
          ),
          input.organizationOpperCustomModels ?? [],
        ),
      ),
      input.claudeConnections ?? {},
    ),
    input.workspaceClaudeConnections ?? {},
    "workspace",
  );
  const providers = new Map(
    configuredProviders(catalogSettings).map((provider) => [provider.id, provider]),
  );
  const requestedNowMs = input.now?.getTime();
  const nowMs =
    typeof requestedNowMs === "number" && Number.isFinite(requestedNowMs)
      ? requestedNowMs
      : Date.now();
  const maxAgeMs =
    typeof input.observationMaxAgeMs === "number" &&
    Number.isFinite(input.observationMaxAgeMs) &&
    input.observationMaxAgeMs >= 0
      ? input.observationMaxAgeMs
      : MODEL_AVAILABILITY_OBSERVATION_MAX_AGE_MS;

  return configuredModels(catalogSettings)
    .filter(
      (model) =>
        isModelAvailableForNewSelection(catalogSettings, model.id) &&
        (input.claudeCodeAvailable === true || !isClaudeCodeModelId(model.id)),
    )
    .map((model) => {
      const provider = providers.get(model.providerId);
      const predecessorModelIds = () => policyPredecessorIdsForModel(catalogSettings, model.id);
      const verdict = evaluateWorkspaceModelPolicy(input.policy, {
        providerId: model.providerId,
        modelId: model.id,
        chargesCredits: modelSpendsCredits(catalogSettings, model),
        predecessorModelIds,
      });
      const allowedByConnections = modelAllowedByConnections(
        input.connectionModelRestrictions ?? {},
        model.id,
      );
      const policyAllowed = verdict.allowed && allowedByConnections;
      const allowedOnlyAsNewerVersion =
        policyAllowed &&
        input.policy != null &&
        !evaluateWorkspaceModelPolicy(input.policy, {
          providerId: model.providerId,
          modelId: model.id,
          chargesCredits: modelSpendsCredits(catalogSettings, model),
        }).allowed;
      // Name the credit switch only when it is the sole reason; an allowlist
      // or connection restriction keeps the generic policy reason.
      const creditsDisabled =
        !verdict.allowed &&
        verdict.reason === "credits" &&
        allowedByConnections &&
        input.policy != null &&
        evaluateWorkspaceModelPolicy(
          { ...input.policy, allowCreditModels: true },
          {
            providerId: model.providerId,
            modelId: model.id,
            chargesCredits: true,
            predecessorModelIds,
          },
        ).allowed;
      const credentialReadiness = credentialReadinessFor({
        model,
        provider,
        codexSubscriptionActive: input.codexSubscriptionActive,
        xaiSubscriptionActive: input.xaiSubscriptionActive === true,
        antigravitySubscriptionActive: input.antigravityModelIds?.includes(model.id) === true,
        cursorSubscriptionActive: input.cursorModelIds?.includes(model.id) === true,
        workspaceGatewayConnectionActive: input.workspaceGatewayConnectionActive === true,
        workspaceOpenRouterConnectionActive: input.workspaceOpenRouterConnectionActive === true,
        workspaceOpperConnectionActive: input.workspaceOpperConnectionActive === true,
        claudeConnections: input.claudeConnections,
        workspaceClaudeConnections: input.workspaceClaudeConnections,
        organizationGatewayConnectionActive: input.organizationGatewayConnectionActive === true,
        organizationOpenRouterConnectionActive:
          input.organizationOpenRouterConnectionActive === true,
        organizationOpperConnectionActive: input.organizationOpperConnectionActive === true,
        organizationDirectConnectionActive: {
          openai: input.organizationDirect?.openai?.active === true,
          azure_openai: input.organizationDirect?.azure_openai?.active === true,
        },
      });
      const unavailableLatencyModes =
        input.observations?.[model.definitionVersion]?.unavailableLatencyModes;
      const newerVersionOf = predecessorModelIds();
      return {
        model,
        credentialReadiness,
        policyAllowed,
        ...(newerVersionOf.length ? { newerVersionOf } : {}),
        ...(allowedOnlyAsNewerVersion ? { allowedOnlyAsNewerVersion: true as const } : {}),
        ...(unavailableLatencyModes?.length ? { unavailableLatencyModes } : {}),
        availability: availabilityFor({
          model,
          credentialReadiness,
          policyAllowed,
          creditsDisabled,
          observation: input.observations?.[model.definitionVersion],
          nowMs,
          maxAgeMs,
        }),
      };
    });
}

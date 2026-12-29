import { z } from "zod";
import type { Settings } from "../settings/schema";
import { canonicalJson } from "./canonical-json";
import {
  DeploymentGatewayCatalogModelSchema,
  DeploymentOpperCatalogModelSchema,
  type DeploymentRegistryProviderSchema,
  type GatewayCatalogModel,
  OpenRouterCatalogModel,
  type OpperCatalogModel,
  parseModelCatalogDocument,
} from "./catalog-document";
import {
  databaseResidencyAgreesWithHost,
  registryProviderResidencyRouteProblems,
  residencyClaimKey,
  warnCatalogResidencyOnce,
  withoutResidency,
} from "./catalog-residency";
import { ModelDefinitionsMapSchema } from "./model-definitions";
import { parseModelProvidersJson } from "./provider-registry-parsing";
import type { RegistryProvider } from "./provider-registry-schema";

function deploymentRegistryProvidersWithHostCredentials(
  settings: Settings,
  providers: readonly z.infer<typeof DeploymentRegistryProviderSchema>[],
): RegistryProvider[] {
  const hostProviders = new Map(
    parseModelProvidersJson(settings.modelProvidersJson).map((provider) => [provider.id, provider]),
  );
  return providers.map((provider) => {
    if (provider.kind !== "api-key") {
      // An anonymous database provider owns its endpoint and residency; an
      // EU claim its route contradicts makes its routes unknown.
      const problems = registryProviderResidencyRouteProblems(provider);
      if (problems.length === 0) return provider;
      warnCatalogResidencyOnce(
        `route:${provider.id}:${canonicalJson(problems)}`,
        `database model catalog provider ${provider.id} has residency claims its route contradicts; its routes are treated as unknown: ${problems.join("; ")}`,
      );
      return withoutResidency(provider);
    }
    const host = hostProviders.get(provider.id);
    if (!host || host.kind !== "api-key") {
      throw new Error(
        `database model catalog provider ${provider.id} has no matching host-authorized api-key transport`,
      );
    }
    const transportIdentity = (candidate: typeof provider | RegistryProvider) => ({
      kind: candidate.kind,
      baseUrl: candidate.baseUrl,
      api: candidate.api,
      wireProfile: candidate.wireProfile,
    });
    if (canonicalJson(transportIdentity(provider)) !== canonicalJson(transportIdentity(host))) {
      throw new Error(
        `database model catalog provider ${provider.id} does not match its host-authorized transport`,
      );
    }
    // Where the transport processes data is part of the transport, so the
    // host configuration that owns the endpoint supplies it. The database
    // document must make the same claim (geography, deployment type and
    // regions) for every listed model; evidence and dates come from the host.
    // A one-sided or different claim makes this provider's routes unknown, so
    // never EU, without failing the rest of the catalog.
    const hostModels = new Map(host.models.map((model) => [model.id, model]));
    const residencyAgrees = databaseResidencyAgreesWithHost(provider, host);
    if (!residencyAgrees) {
      warnCatalogResidencyOnce(
        `claim:${provider.id}:${canonicalJson(
          provider.models.map((model) => residencyClaimKey(model.residency ?? provider.residency)),
        )}`,
        `database model catalog provider ${provider.id} does not make the same residency claim as its host-authorized transport; its routes are treated as unknown`,
      );
    }
    const { residency: _databaseResidency, ...providerWithoutResidency } = provider;
    return {
      ...providerWithoutResidency,
      ...(residencyAgrees && host.residency !== undefined ? { residency: host.residency } : {}),
      models: provider.models.map(({ residency: _modelResidency, ...model }) => {
        const hostResidency = hostModels.get(model.id)?.residency;
        return residencyAgrees && hostResidency !== undefined
          ? { ...model, residency: hostResidency }
          : model;
      }),
      ...(host.defaultHeaders === undefined ? {} : { defaultHeaders: host.defaultHeaders }),
      ...(host.defaultQuery === undefined ? {} : { defaultQuery: host.defaultQuery }),
      ...(host.publicDefaultHeaderNames === undefined
        ? {}
        : { publicDefaultHeaderNames: host.publicDefaultHeaderNames }),
      ...(host.publicDefaultQueryNames === undefined
        ? {}
        : { publicDefaultQueryNames: host.publicDefaultQueryNames }),
      ...(host.apiKey === undefined ? {} : { apiKey: host.apiKey }),
      ...(host.apiKeyEnv === undefined ? {} : { apiKeyEnv: host.apiKeyEnv }),
    };
  });
}

/** Pure secret-free database catalog overlay. getSettings remains env-only. */
/**
 * OPENGENI_MANAGED_MODELS_JSON: the managed-provider slice of a catalog
 * document for code catalog mode. Each present array uses the database
 * document's exact strict entry schema (so no entry may carry `pricing`,
 * credentials, or billing) and replaces that provider's reviewed code table;
 * an omitted array keeps it. Price authority stays with provider-reported
 * cost (Gateway/Opper), the reviewed code snapshot, and
 * OPENGENI_MODEL_PRICING_JSON, which boot validation requires for every
 * credits-billed product without a reviewed price.
 *
 * `modelDefinitions` carries the deployment's live model definitions (see
 * CatalogModelDefinitionSchema). A definition's `pricing` is operator
 * authority like OPENGENI_MODEL_PRICING_JSON: it prices the model it names.
 */
export const ManagedModelsOverride = z
  .object({
    gatewayModels: z.array(DeploymentGatewayCatalogModelSchema).optional(),
    openrouterModels: z.array(OpenRouterCatalogModel).optional(),
    opperModels: z.array(DeploymentOpperCatalogModelSchema).optional(),
    modelDefinitions: ModelDefinitionsMapSchema.optional(),
  })
  .strict()
  .superRefine((override, context) => {
    const unique = (
      key: "gatewayModels" | "openrouterModels" | "opperModels",
      ids: (model: { upstreamModelId: string }) => string[],
    ) => {
      const seen = new Set<string>();
      (override[key] ?? []).forEach((model, index) => {
        for (const id of ids(model)) {
          if (seen.has(id)) {
            context.addIssue({
              code: "custom",
              path: [key, index, "upstreamModelId"],
              message: `duplicate ${key} model id ${id}`,
            });
          }
          seen.add(id);
        }
      });
    };
    unique("gatewayModels", (model) => {
      const gateway = model as GatewayCatalogModel;
      return [gateway.upstreamModelId, gateway.productId, gateway.workspaceProductId];
    });
    unique("openrouterModels", (model) => [
      model.upstreamModelId,
      ...(model as OpenRouterCatalogModel).aliases,
    ]);
    unique("opperModels", (model) => [
      model.upstreamModelId,
      ...(model as OpperCatalogModel).aliases,
    ]);
  });

export type ManagedModelsOverride = z.infer<typeof ManagedModelsOverride>;

const parsedManagedModelsJson = new Map<string, ManagedModelsOverride>();

/** Parse and validate OPENGENI_MANAGED_MODELS_JSON (memoized per raw value). */
export function parseManagedModelsJson(raw: string): ManagedModelsOverride {
  const cached = parsedManagedModelsJson.get(raw);
  if (cached) return cached;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new Error("OPENGENI_MANAGED_MODELS_JSON must be valid JSON", {
      cause: error,
    });
  }
  const result = ManagedModelsOverride.safeParse(json);
  if (!result.success) {
    throw new Error(
      `OPENGENI_MANAGED_MODELS_JSON is invalid: ${result.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  if (parsedManagedModelsJson.size > 16) parsedManagedModelsJson.clear();
  parsedManagedModelsJson.set(raw, result.data);
  return result.data;
}

/** The code-mode managed model override; always empty in database mode. */
export function codeModeManagedModels(settings: Settings): ManagedModelsOverride {
  if (settings.modelCatalogSource !== "code" || !settings.managedModelsJson?.trim()) return {};
  return parseManagedModelsJson(settings.managedModelsJson);
}

export function applyModelCatalogDocument(settings: Settings, rawDocument: unknown): Settings {
  const document = parseModelCatalogDocument(rawDocument);
  const defaultModel = document.defaultModel ?? document.builtInModels[0]!;
  const resolved = {
    ...settings,
    openaiModel: defaultModel,
    // Keep the complete built-in membership, including the default. The worker
    // replaces openaiModel with the exact turn model; the run-scoped router
    // needs one stable built-in id in this allow-list so a bare provider model
    // is not temporarily claimed by OpenAI/Azure during name re-resolution.
    openaiAllowedModels: document.builtInModels.join(","),
    modelProvidersJson: JSON.stringify(
      deploymentRegistryProvidersWithHostCredentials(settings, document.registryProviders),
    ),
    resolvedGatewayModelsJson: JSON.stringify(document.gatewayModels),
    resolvedOpenRouterModelsJson: JSON.stringify(document.openrouterModels),
    resolvedOpperModelsJson: JSON.stringify(document.opperModels),
    resolvedCodexModelsJson:
      document.codexModels === undefined ? undefined : JSON.stringify(document.codexModels),
    resolvedModelDefinitionsJson: JSON.stringify(document.modelDefinitions),
    modelNotesJson: JSON.stringify(document.modelNotes),
  };
  return resolved;
}

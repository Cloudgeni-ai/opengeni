import { CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX } from "./cursor-subscription-ids";
import { ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX } from "@opengeni/antigravity-subscription/constants";
import { CODEX_MODEL_ID_PREFIX } from "@opengeni/codex/constants";
import { isDirectModelProviderId } from "@opengeni/contracts";
import { XAI_SUBSCRIPTION_MODEL_ID_PREFIX } from "@opengeni/xai-subscription";
import { z } from "zod";
import { ModelPricingScheduleSchema, ModelPricingSchema } from "../billing/pricing-schemas";
import { reviewedCodexCatalogCapabilities } from "./builtin-models";
import { ModelCapabilitiesV1Schema } from "./capabilities";
import { ModelNote } from "./cost-classes";
import {
  ModelDefinitionsMapSchema,
  ModelLogoUrlSchema,
  ModelSupersedesSchema,
} from "./model-definitions";
import {
  OPENROUTER_MODEL_ID_PREFIX,
  OPPER_MODEL_ID_PREFIX,
  ORGANIZATION_COMPATIBLE_PROVIDER_ID_PREFIX,
  RESERVED_MODEL_PROVIDER_IDS,
  WORKSPACE_GATEWAY_MODEL_ID_PREFIX,
} from "./provider-ids";
import { RegistryModelSchema, RegistryProviderSchema } from "./provider-registry-schema";

export const GatewayCatalogModel = z
  .object({
    productId: z.string().min(1),
    workspaceProductId: z.string().min(1).startsWith(WORKSPACE_GATEWAY_MODEL_ID_PREFIX),
    upstreamModelId: z.string().min(1),
    label: z.string().min(1),
    shortLabel: z.string().min(1).max(64).optional(),
    logoUrl: ModelLogoUrlSchema.optional(),
    providers: z.array(z.string().min(1)).min(1),
    /** The `upstreamModelId` of the curated model this one replaces (see `RegistryModelSchema`). */
    supersedes: ModelSupersedesSchema.optional(),
    implicitCaching: z.boolean().default(false),
    vision: z.boolean().default(false),
    inputFileMediaTypes: z.array(z.string().min(1)).default([]),
    contextWindowTokens: z.number().int().positive().default(1_000_000),
    effectiveContextWindowTokens: z.number().int().positive().default(900_000),
    autoCompactTokenLimit: z.number().int().positive().default(850_000),
    pricing: z.union([ModelPricingSchema, ModelPricingScheduleSchema]).optional(),
    credentialSource: z.never().optional(),
    billing: z.never().optional(),
    apiKey: z.never().optional(),
  })
  .strict();

export type GatewayCatalogModel = z.infer<typeof GatewayCatalogModel>;

export const OpenRouterCatalogModel = z
  .object({
    upstreamModelId: z.string().min(1).endsWith(":free"),
    label: z.string().min(1),
    shortLabel: z.string().min(1).max(64).optional(),
    logoUrl: ModelLogoUrlSchema.optional(),
    aliases: z.array(z.string().min(1)).default([]),
    /** The `upstreamModelId` of the curated model this one replaces (see `RegistryModelSchema`). */
    supersedes: ModelSupersedesSchema.optional(),
    capabilities: ModelCapabilitiesV1Schema,
    contextWindowTokens: z.number().int().positive().optional(),
    effectiveContextWindowTokens: z.number().int().positive().optional(),
    autoCompactTokenLimit: z.number().int().positive().optional(),
    toolOutputTruncationTokens: z.number().int().positive().optional(),
    credentialSource: z.never().optional(),
    billing: z.never().optional(),
    pricing: z.never().optional(),
    apiKey: z.never().optional(),
  })
  .strict();

export type OpenRouterCatalogModel = z.infer<typeof OpenRouterCatalogModel>;

/**
 * One reviewed Opper route. `upstreamModelId` is Opper's exact catalogue id:
 * a bare upstream name is a pool (Opper picks the serving provider), while a
 * `provider/model` id pins one route and region. Curated entries pin a route.
 * Code-defined entries may carry a reviewed price; database documents may not.
 */
export const OpperCatalogModel = z
  .object({
    upstreamModelId: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:-]*)*$/u),
    label: z.string().min(1),
    shortLabel: z.string().min(1).max(64).optional(),
    logoUrl: ModelLogoUrlSchema.optional(),
    aliases: z.array(z.string().min(1)).default([]),
    /** The `upstreamModelId` of the curated model this one replaces (see `RegistryModelSchema`). */
    supersedes: ModelSupersedesSchema.optional(),
    capabilities: ModelCapabilitiesV1Schema,
    contextWindowTokens: z.number().int().positive().optional(),
    effectiveContextWindowTokens: z.number().int().positive().optional(),
    autoCompactTokenLimit: z.number().int().positive().optional(),
    toolOutputTruncationTokens: z.number().int().positive().optional(),
    /** Opper's advertised `max_output_tokens` for this route. Sent as
     * `max_tokens` on every Chat request that does not set its own, because
     * Opper otherwise caps output at 4,096 tokens, which hidden reasoning can
     * exhaust before any answer. Must not exceed the route's real limit:
     * Opper rejects (400), it does not clamp. */
    maxOutputTokens: z.number().int().positive().optional(),
    pricing: z.union([ModelPricingSchema, ModelPricingScheduleSchema]).optional(),
    credentialSource: z.never().optional(),
    billing: z.never().optional(),
    apiKey: z.never().optional(),
  })
  .strict();

export type OpperCatalogModel = z.infer<typeof OpperCatalogModel>;

const DeploymentRegistryBaseUrl = z
  .string()
  .url()
  .superRefine((value, context) => {
    const url = new URL(value);
    if (url.username || url.password) {
      context.addIssue({
        code: "custom",
        message: "database catalog provider baseUrl must not contain userinfo",
      });
    }
    if (url.search) {
      context.addIssue({
        code: "custom",
        message: "database catalog provider baseUrl must not contain a query",
      });
    }
    if (url.hash) {
      context.addIssue({
        code: "custom",
        message: "database catalog provider baseUrl must not contain a fragment",
      });
    }
  });

const DeploymentRegistryProviderKind = z.enum(["api-key", "anonymous"]);

const DeploymentRegistryModelSchema = RegistryModelSchema.safeExtend({
  pricing: z.never().optional(),
  listPricingModelId: z.never().optional(),
  listPricing: z.never().optional(),
  listPricingAzureDeployment: z.never().optional(),
  definition: z.never().optional(),
}).strict();

export const DeploymentRegistryProviderSchema = RegistryProviderSchema.safeExtend({
  kind: DeploymentRegistryProviderKind.default("api-key"),
  baseUrl: DeploymentRegistryBaseUrl,
  models: z.array(DeploymentRegistryModelSchema).min(1),
  apiKey: z.never().optional(),
  apiKeyEnv: z.never().optional(),
  defaultHeaders: z.never().optional(),
  defaultQuery: z.never().optional(),
  publicDefaultHeaderNames: z.never().optional(),
  publicDefaultQueryNames: z.never().optional(),
}).strict();

export const DeploymentGatewayCatalogModelSchema = GatewayCatalogModel.safeExtend({
  pricing: z.never().optional(),
}).strict();

export const DeploymentOpperCatalogModelSchema = OpperCatalogModel.safeExtend({
  pricing: z.never().optional(),
}).strict();

export const CodexCatalogModelSchema = RegistryModelSchema.safeExtend({
  retired: z.boolean().optional(),
  id: z.string().regex(/^codex\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
  upstreamModelId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
  capabilities: ModelCapabilitiesV1Schema,
  pricing: z.never().optional(),
  residency: z.never().optional(),
  definition: z.never().optional(),
  maxOutputTokens: z.never().optional(),
  claude: z.never().optional(),
})
  .strict()
  .superRefine((model, context) => {
    if (model.id !== `${CODEX_MODEL_ID_PREFIX}${model.upstreamModelId}`) {
      context.addIssue({
        code: "custom",
        path: ["id"],
        message: "Codex product id must match its upstream model slug",
      });
    }
  })
  .transform((model) => ({
    ...model,
    capabilities: reviewedCodexCatalogCapabilities(model.upstreamModelId, model.capabilities),
  }));

export const ModelCatalogDocument = z
  .object({
    schemaVersion: z.literal(1),
    /** Canonical deployment default. Omission preserves the V1 first-built-in
     * fallback for existing documents; operators should set this explicitly
     * when cutting over a registry or connected-subscription default. */
    defaultModel: z.string().min(1).optional(),
    builtInModels: z.array(z.string().min(1)),
    registryProviders: z.array(DeploymentRegistryProviderSchema).default([]),
    codexModels: z.array(CodexCatalogModelSchema).optional(),
    gatewayModels: z.array(DeploymentGatewayCatalogModelSchema).default([]),
    openrouterModels: z.array(OpenRouterCatalogModel).default([]),
    /** Reviewed paid Opper routes. Membership only: price comes from Opper's
     * per-response reported cost, with the reviewed code snapshot (or
     * OPENGENI_MODEL_PRICING_JSON) as fallback/validation, never here. */
    opperModels: z.array(DeploymentOpperCatalogModelSchema).default([]),
    /**
     * Live definitions of models any provider offers, by product id or
     * `claude/<upstream id>`: limits, efforts, capabilities, Claude wire
     * features, labels and price. Each wins over the compiled profile.
     * Definitions add no membership; a key no model uses is inert.
     */
    modelDefinitions: ModelDefinitionsMapSchema.default({}),
    modelNotes: z.record(z.string().min(1), ModelNote).default({}),
    billing: z.never().optional(),
    enabled: z.never().optional(),
    apiKey: z.never().optional(),
    bands: z.never().optional(),
  })
  .strict()
  .superRefine((document, context) => {
    if (document.builtInModels.length === 0 && !document.defaultModel) {
      context.addIssue({
        code: "custom",
        path: ["defaultModel"],
        message: "catalogs without built-in models require an explicit default model",
      });
    }
    const productIds = new Set<string>();
    const providerIds = new Set<string>();
    const gatewayUpstreamIds = new Set<string>();
    const add = (id: string, path: Array<string | number>): void => {
      if (/[\u000A\u000D|]/u.test(id)) {
        context.addIssue({
          code: "custom",
          path,
          message: "catalog product ids must not contain newlines or the | field separator",
        });
      }
      if (productIds.has(id)) {
        context.addIssue({
          code: "custom",
          path,
          message: `duplicate product id ${id}`,
        });
      }
      productIds.add(id);
    };
    document.builtInModels.forEach((id, index) => add(id, ["builtInModels", index]));
    document.codexModels?.forEach((model, index) => add(model.id, ["codexModels", index, "id"]));
    if (
      document.codexModels?.some((model) => model.retired && model.id === document.defaultModel)
    ) {
      context.addIssue({
        code: "custom",
        path: ["defaultModel"],
        message: "a retired model cannot be the deployment default",
      });
    }
    document.registryProviders.forEach((provider, providerIndex) => {
      if (
        RESERVED_MODEL_PROVIDER_IDS.has(provider.id) ||
        isDirectModelProviderId(provider.id) ||
        provider.id.startsWith(ORGANIZATION_COMPATIBLE_PROVIDER_ID_PREFIX)
      ) {
        context.addIssue({
          code: "custom",
          path: ["registryProviders", providerIndex, "id"],
          message: `provider id ${provider.id} is reserved for a reviewed Opengeni provider`,
        });
      }
      if (providerIds.has(provider.id)) {
        context.addIssue({
          code: "custom",
          path: ["registryProviders", providerIndex, "id"],
          message: `duplicate provider id ${provider.id}`,
        });
      }
      providerIds.add(provider.id);
      provider.models.forEach((model, modelIndex) =>
        add(model.id, ["registryProviders", providerIndex, "models", modelIndex, "id"]),
      );
    });
    document.gatewayModels.forEach((model, index) => {
      if (gatewayUpstreamIds.has(model.upstreamModelId)) {
        context.addIssue({
          code: "custom",
          path: ["gatewayModels", index, "upstreamModelId"],
          message: `duplicate Gateway upstream model id ${model.upstreamModelId}`,
        });
      }
      gatewayUpstreamIds.add(model.upstreamModelId);
      add(model.productId, ["gatewayModels", index, "productId"]);
      add(model.workspaceProductId, ["gatewayModels", index, "workspaceProductId"]);
    });
    document.openrouterModels.forEach((model, index) =>
      add(`${OPENROUTER_MODEL_ID_PREFIX}${model.upstreamModelId}`, [
        "openrouterModels",
        index,
        "upstreamModelId",
      ]),
    );
    document.opperModels.forEach((model, index) =>
      add(`${OPPER_MODEL_ID_PREFIX}${model.upstreamModelId}`, [
        "opperModels",
        index,
        "upstreamModelId",
      ]),
    );
    if (document.defaultModel && /[\u000A\u000D|]/u.test(document.defaultModel)) {
      context.addIssue({
        code: "custom",
        path: ["defaultModel"],
        message: "catalog default model must not contain newlines or the | field separator",
      });
    }
    if (
      document.defaultModel &&
      !productIds.has(document.defaultModel) &&
      !(
        document.codexModels === undefined &&
        document.defaultModel.startsWith(CODEX_MODEL_ID_PREFIX)
      ) &&
      !document.defaultModel.startsWith(XAI_SUBSCRIPTION_MODEL_ID_PREFIX) &&
      !document.defaultModel.startsWith(ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX) &&
      !document.defaultModel.startsWith(CURSOR_SUBSCRIPTION_MODEL_ID_PREFIX)
    ) {
      context.addIssue({
        code: "custom",
        path: ["defaultModel"],
        message:
          "catalog default model must reference deployment catalog membership or a connected-subscription product",
      });
    }
    for (const productId of Object.keys(document.modelNotes)) {
      if (!productIds.has(productId)) {
        context.addIssue({
          code: "custom",
          path: ["modelNotes", productId],
          message: "model note references a product id outside the deployment catalog",
        });
      }
    }
  });

export type ModelCatalogDocument = z.infer<typeof ModelCatalogDocument>;

export function parseModelCatalogDocument(value: unknown): ModelCatalogDocument {
  return ModelCatalogDocument.parse(value);
}

/**
 * The catalog document as the upsert stores it. Releases before live model
 * definitions parse the stored document strictly and fail closed, readiness
 * included, on a key they don't know. So an empty `modelDefinitions` is left
 * out: a catalog that uses no live definition (no `modelDefinitions` entry
 * and no registry-model `maxOutputTokens` or `claude`) stays readable by them
 * during a mixed-version rollout or after a rollback, and re-storing a
 * catalog they wrote leaves it unchanged. Readers default the absent map to
 * `{}`. Give any later defaulted key the same treatment.
 */
export function modelCatalogStorageDocument(
  document: ModelCatalogDocument,
): Omit<ModelCatalogDocument, "modelDefinitions"> &
  Partial<Pick<ModelCatalogDocument, "modelDefinitions">> {
  if (Object.keys(document.modelDefinitions).length > 0) return document;
  const { modelDefinitions: _empty, ...stored } = document;
  return stored;
}

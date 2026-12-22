import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { ReasoningEffort } from "../reasoning-effort";

export const WORKSPACE_GATEWAY_CUSTOM_MODEL_UPSTREAM_ID_MAX_LENGTH = 238;

/**
 * A custom model's own live model definition: what the runtime uses for the
 * model (limits, reasoning efforts and default, capabilities, Claude wire
 * features, labels), over the deployment's definition and the compiled
 * profile of the same model. Every field is optional; an omitted field keeps
 * the model's own value. The server validates the definition against the
 * model and refuses an inconsistent one (for example a compaction limit at or
 * above the context window). See docs/model-providers.md, "Live model
 * definitions".
 */
export const CustomModelDefinition = /* @__PURE__ */ defineSchema(() => {
  const tokens = z.number().int().positive().max(100_000_000);
  return z
    .object({
      label: z.string().min(1).max(256).optional(),
      shortLabel: z.string().min(1).max(64).optional(),
      logoUrl: z.string().min(1).max(2048).optional(),
      contextWindowTokens: tokens.optional(),
      effectiveContextWindowTokens: tokens.optional(),
      autoCompactTokenLimit: tokens.optional(),
      toolOutputTruncationTokens: tokens.optional(),
      /** Claude models only: the model's own output limit. */
      maxOutputTokens: tokens.optional(),
      /** A complete `ModelCapabilitiesV1` declaration that replaces the model's own. */
      capabilities: z.record(z.string(), z.unknown()).optional(),
      /** The reasoning efforts the model accepts, lowest first (empty: none). */
      reasoningEfforts: z.array(ReasoningEffort).max(16).optional(),
      defaultReasoningEffort: ReasoningEffort.nullable().optional(),
      /** Claude models only: the Claude Messages features the model supports. */
      claude: z
        .object({
          prefixBoundThinking: primitives.optionalBoolean,
          progressUpdates: primitives.optionalBoolean,
          conversationSystemMessages: primitives.optionalBoolean,
        })
        .strict()
        .optional(),
    })
    .strict();
});

export type CustomModelDefinition = z.infer<typeof CustomModelDefinition>;

/** Set (or with null, clear) a custom model's own live definition. */
export const SetCustomModelDefinitionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      expectedVersion: primitives.positiveInteger,
      definition: CustomModelDefinition.nullable(),
    })
    .strict(),
);

export type SetCustomModelDefinitionRequest = z.infer<typeof SetCustomModelDefinitionRequest>;

export const CreateWorkspaceGatewayCustomModelRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      upstreamModelId: primitives.string
        .max(WORKSPACE_GATEWAY_CUSTOM_MODEL_UPSTREAM_ID_MAX_LENGTH)
        .regex(/^[!-{}-~]+$/),
      label: z
        .string()
        .min(1)
        .max(128)
        .refine((value) => new TextEncoder().encode(value).byteLength <= 128, {
          message: "label must be at most 128 UTF-8 bytes",
        })
        .refine((value) => !/[\r\n|]/u.test(value), {
          message: "label must not contain newlines or the | field separator",
        })
        .optional(),
      /** The model's own live definition (see `CustomModelDefinition`). */
      definition: CustomModelDefinition.optional(),
    })
    .strict(),
);

export type CreateWorkspaceGatewayCustomModelRequest = z.infer<
  typeof CreateWorkspaceGatewayCustomModelRequest
>;

export const DeleteWorkspaceGatewayCustomModelRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      expectedVersion: primitives.positiveInteger,
      operationId: primitives.uuid,
    })
    .strict(),
);

export type DeleteWorkspaceGatewayCustomModelRequest = z.infer<
  typeof DeleteWorkspaceGatewayCustomModelRequest
>;

export const WorkspaceGatewayCustomModel = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    upstreamModelId: primitives.string,
    label: primitives.nullableString,
    /** The model's own live definition; null or omitted when it has none. */
    definition: CustomModelDefinition.nullable().optional(),
    version: primitives.positiveInteger,
    createdAt: primitives.dateTime,
    updatedAt: primitives.dateTime,
  }),
);

export type WorkspaceGatewayCustomModel = z.infer<typeof WorkspaceGatewayCustomModel>;

export const WorkspaceGatewayCustomModelsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    models: z.array(WorkspaceGatewayCustomModel),
  }),
);

export type WorkspaceGatewayCustomModelsResponse = z.infer<
  typeof WorkspaceGatewayCustomModelsResponse
>;

export const CreateWorkspaceOpenRouterCustomModelRequest = CreateWorkspaceGatewayCustomModelRequest;

export type CreateWorkspaceOpenRouterCustomModelRequest = z.infer<
  typeof CreateWorkspaceOpenRouterCustomModelRequest
>;

export const DeleteWorkspaceOpenRouterCustomModelRequest = DeleteWorkspaceGatewayCustomModelRequest;

export type DeleteWorkspaceOpenRouterCustomModelRequest = z.infer<
  typeof DeleteWorkspaceOpenRouterCustomModelRequest
>;

export const WorkspaceOpenRouterCustomModel = WorkspaceGatewayCustomModel;

export type WorkspaceOpenRouterCustomModel = z.infer<typeof WorkspaceOpenRouterCustomModel>;

export const WorkspaceOpenRouterCustomModelsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    models: z.array(WorkspaceOpenRouterCustomModel),
  }),
);

export type WorkspaceOpenRouterCustomModelsResponse = z.infer<
  typeof WorkspaceOpenRouterCustomModelsResponse
>;

export const CreateWorkspaceOpperCustomModelRequest = CreateWorkspaceGatewayCustomModelRequest;

export type CreateWorkspaceOpperCustomModelRequest = z.infer<
  typeof CreateWorkspaceOpperCustomModelRequest
>;

export const DeleteWorkspaceOpperCustomModelRequest = DeleteWorkspaceGatewayCustomModelRequest;

export type DeleteWorkspaceOpperCustomModelRequest = z.infer<
  typeof DeleteWorkspaceOpperCustomModelRequest
>;

// Same row shape as the Gateway/OpenRouter custom model; no separate schema
// so the public surface keeps one canonical name for it.
export type WorkspaceOpperCustomModel = WorkspaceGatewayCustomModel;

export const WorkspaceOpperCustomModelsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    models: z.array(WorkspaceGatewayCustomModel),
  }),
);

export type WorkspaceOpperCustomModelsResponse = z.infer<typeof WorkspaceOpperCustomModelsResponse>;

/** What an organization custom model serves: chat (agents, chat completions) or embeddings. */
export const OrganizationCustomModelKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["chat", "embedding"]),
);

export type OrganizationCustomModelKind = z.infer<typeof OrganizationCustomModelKind>;

export const CreateOrganizationProviderCustomModelRequest = /* @__PURE__ */ defineSchema(() =>
  CreateWorkspaceGatewayCustomModelRequest.extend({
    /**
     * Defaults to `chat`. `embedding` (OpenAI and Azure OpenAI only) adds an
     * embeddings model or deployment that serves the embeddings endpoint and
     * is never offered to agents or chat completions.
     */
    kind: OrganizationCustomModelKind.optional(),
  }),
);

export type CreateOrganizationProviderCustomModelRequest = z.infer<
  typeof CreateOrganizationProviderCustomModelRequest
>;

export const DeleteOrganizationProviderCustomModelRequest =
  DeleteWorkspaceGatewayCustomModelRequest;

export type DeleteOrganizationProviderCustomModelRequest = z.infer<
  typeof DeleteOrganizationProviderCustomModelRequest
>;

/**
 * An administrator's own list rate for a connected model, in USD micros
 * (1 USD = 1,000,000) per 1M tokens. Without a cached-input rate, cached
 * input is priced as input.
 */
export const ConnectedModelListPricing = /* @__PURE__ */ defineSchema(() => {
  const rate = z.number().int().min(0).max(1_000_000_000_000);
  return z
    .object({
      inputMicrosPerMillionTokens: rate,
      cachedInputMicrosPerMillionTokens: rate.optional(),
      cacheWriteMicrosPerMillionTokens: rate.optional(),
      outputMicrosPerMillionTokens: rate,
    })
    .strict();
});

export type ConnectedModelListPricing = z.infer<typeof ConnectedModelListPricing>;

/**
 * How an Azure OpenAI deployment priced like a catalogue model is deployed,
 * which sets its price: Global Standard is the catalogue rate, a Data Zone
 * Standard deployment (US or EU zone) costs more, and Regional Standard has
 * no verified rate for most models. Azure only; absent means Global Standard.
 */
export const CONNECTED_MODEL_AZURE_DEPLOYMENTS = [
  "global",
  "data_zone_us",
  "data_zone_eu",
  "regional",
] as const;

export const ConnectedModelAzureDeployment = /* @__PURE__ */ defineSchema(() =>
  z.enum(CONNECTED_MODEL_AZURE_DEPLOYMENTS),
);

export type ConnectedModelAzureDeployment = z.infer<typeof ConnectedModelAzureDeployment>;

/**
 * What a connected model's usage costs, for usage estimates, spend limits
 * and Insights (never a charge): the catalogue model whose list rate it
 * shares, such as an Azure deployment's base model (at the rate of the
 * deployment's type), or the administrator's own rate.
 */
export const ConnectedModelListPrice = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("basis", [
    z
      .object({
        basis: z.literal("model"),
        modelId: primitives.string
          .min(1)
          .max(256)
          .regex(/^[!-~]+$/),
        /** Azure OpenAI deployments only; absent means Global Standard. */
        azureDeployment: ConnectedModelAzureDeployment.optional(),
      })
      .strict(),
    z.object({ basis: z.literal("custom"), pricing: ConnectedModelListPricing }).strict(),
  ]),
);

export type ConnectedModelListPrice = z.infer<typeof ConnectedModelListPrice>;

export const OrganizationProviderCustomModel = /* @__PURE__ */ defineSchema(() =>
  WorkspaceGatewayCustomModel.extend({
    /** `chat` or (OpenAI and Azure OpenAI only) `embedding`. */
    kind: OrganizationCustomModelKind.optional(),
    /**
     * OpenAI, Azure OpenAI and OpenAI-compatible models only (their providers
     * report no cost): the price the model was given, or null.
     */
    listPrice: ConnectedModelListPrice.nullable().optional(),
    /**
     * OpenAI, Azure OpenAI and OpenAI-compatible models only: whether its
     * usage gets a cost estimate. False means its calls are recorded as
     * unpriced and spend limits can't count them.
     */
    listPriceKnown: z.boolean().optional(),
  }),
);

export type OrganizationProviderCustomModel = z.infer<typeof OrganizationProviderCustomModel>;

export const OrganizationProviderCustomModelsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    models: z.array(OrganizationProviderCustomModel),
    /**
     * OpenAI and Azure OpenAI only: catalogue models with a known list rate
     * that a model can be priced from.
     */
    priceBasisModelIds: z.array(primitives.string).optional(),
  }),
);

export type OrganizationProviderCustomModelsResponse = z.infer<
  typeof OrganizationProviderCustomModelsResponse
>;

/** Set or clear (null) what an organization model's usage costs. */
export const SetOrganizationCustomModelListPriceRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      expectedVersion: primitives.positiveInteger,
      listPrice: ConnectedModelListPrice.nullable(),
    })
    .strict(),
);

export type SetOrganizationCustomModelListPriceRequest = z.infer<
  typeof SetOrganizationCustomModelListPriceRequest
>;

/**
 * Set or clear (null) what a workspace model key's model costs. Its price is
 * not part of the key's version, so no version is expected.
 */
export const SetWorkspaceModelKeyListPriceRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ listPrice: ConnectedModelListPrice.nullable() }).strict(),
);

export type SetWorkspaceModelKeyListPriceRequest = z.infer<
  typeof SetWorkspaceModelKeyListPriceRequest
>;

/** Catalogue models with a known list rate that a connected model can be priced like. */
export const ModelPriceBasisModelsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ priceBasisModelIds: z.array(primitives.string) }),
);

export type ModelPriceBasisModelsResponse = z.infer<typeof ModelPriceBasisModelsResponse>;

/**
 * A model the deployment itself configures (its built-in OpenAI or Azure
 * OpenAI route, or a deployment registry provider), with the price the
 * organization gave it. The organization's price is used only while the
 * deployment leaves the model unpriced (`deploymentPriced: false`); it
 * feeds usage estimates, Insights, task limits and allowances counting
 * unbilled usage, and is never a charge.
 */
export const OrganizationDeploymentModel = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** The product model id, such as an Azure deployment name. */
    id: primitives.string,
    label: primitives.string,
    upstreamModelId: primitives.string,
    /** Served by Azure OpenAI: a base-model price may name a deployment type. */
    azureOpenAI: z.boolean(),
    /**
     * The deployment prices the model itself (an operator
     * `OPENGENI_MODEL_PRICING_JSON` entry, a registry or catalogue rate), so
     * the organization's price is not used.
     */
    deploymentPriced: z.boolean(),
    /** The organization's price, or null. */
    listPrice: ConnectedModelListPrice.nullable(),
    /** Whether the model's usage gets a cost estimate. */
    listPriceKnown: z.boolean(),
    /** The version a price change names; 0 when the organization never priced it. */
    version: primitives.nonnegativeInteger,
  }),
);

export type OrganizationDeploymentModel = z.infer<typeof OrganizationDeploymentModel>;

export const OrganizationDeploymentModelsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    models: z.array(OrganizationDeploymentModel),
    /** Catalogue models with a known list rate that a model can be priced from. */
    priceBasisModelIds: z.array(primitives.string),
  }),
);

export type OrganizationDeploymentModelsResponse = z.infer<
  typeof OrganizationDeploymentModelsResponse
>;

/**
 * Set or clear (null) what the organization's usage of a deployment model
 * costs. `expectedVersion` is the model's `version` as last read (0 before
 * its first price).
 */
export const SetOrganizationDeploymentModelListPriceRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      expectedVersion: primitives.nonnegativeInteger,
      listPrice: ConnectedModelListPrice.nullable(),
    })
    .strict(),
);

export type SetOrganizationDeploymentModelListPriceRequest = z.infer<
  typeof SetOrganizationDeploymentModelListPriceRequest
>;

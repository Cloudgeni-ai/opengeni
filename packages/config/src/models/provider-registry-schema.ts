import {
  CONNECTED_MODEL_AZURE_DEPLOYMENTS,
  CompatibleModelAuthHeader,
  ModelResidencyDeclaration,
} from "@opengeni/contracts";
import { z } from "zod";
import { ModelPricingScheduleSchema, ModelPricingSchema } from "../billing/pricing-schemas";
import { registryId } from "../settings/env-values";
import { ModelCapabilitiesV1Schema } from "./capabilities";
import {
  ClaudeModelProtocolSchema,
  ModelDefinitionSchema,
  ModelDefinitionTokenCount,
  ModelLogoUrlSchema,
  ModelSupersedesSchema,
} from "./model-definitions";
import { ModelProviderApi, ModelProviderWireProfile, RegistryProviderKind } from "./provider-kinds";

/**
 * Kinds only a tenant's own connection adds (a workspace's or an
 * organization's), never a deployment catalog. Their models are ids under the
 * overlay's reserved provider namespace.
 */
export const TENANT_OVERLAY_PROVIDER_KINDS: ReadonlySet<string> = new Set<RegistryProviderKind>([
  "vercel-gateway-workspace",
  "vercel-gateway-organization",
  "direct-openai-workspace",
  "direct-azure-workspace",
  "direct-compatible-workspace",
  "direct-openai-organization",
  "direct-azure-organization",
  "direct-compatible-organization",
  "openrouter-workspace",
  "openrouter-organization",
  "opper-workspace",
  "opper-organization",
  "anthropic-organization",
  "claude-subscription-organization",
  "anthropic-workspace",
  "claude-subscription-workspace",
]);

export const RegistryModelSchema = z
  .object({
    id: z.string().min(1), // canonical Opengeni product id
    upstreamModelId: z.string().min(1).optional(), // exact provider slug; defaults to id
    aliases: z.array(z.string().min(1)).optional(), // accepted input only; never sent upstream
    label: z.string().min(1).optional(), // display name; defaults to id
    shortLabel: z.string().min(1).max(64).optional(), // compact UI label; optional
    logoUrl: ModelLogoUrlSchema.optional(),
    contextWindowTokens: z.number().int().positive().optional(),
    effectiveContextWindowTokens: z.number().int().positive().optional(),
    autoCompactTokenLimit: z.number().int().positive().optional(),
    // Canonical model-facing function/tool-result policy. The runtime applies
    // the same 1.2x serialization allowance as Codex when materializing output.
    toolOutputTruncationTokens: z.number().int().positive().optional(),
    reasoningEffort: z.boolean().optional(), // legacy compatibility input/projection
    hostedWebSearch: z.boolean().optional(), // legacy compatibility input/projection
    hostedWebSearchContextSize: z.enum(["low", "medium", "high"]).optional(),
    capabilities: ModelCapabilitiesV1Schema.optional(),
    pricing: z.union([ModelPricingSchema, ModelPricingScheduleSchema]).optional(),
    // Claude Messages only: the model's output limit and wire features. Absent
    // keeps the compiled profile of the upstream model (CLAUDE_NATIVE_MODEL_PROFILES).
    maxOutputTokens: ModelDefinitionTokenCount.optional(),
    claude: ClaudeModelProtocolSchema.optional(),
    // A tenant's own live definition of this model (an organization's or a
    // workspace's custom model), applied over everything else. Set only by
    // Opengeni's connection overlays; catalog documents refuse it.
    definition: ModelDefinitionSchema.optional(),
    // Reference price of a model whose provider reports no cost (an Azure
    // deployment, an OpenAI-compatible endpoint): the catalogue model whose
    // list rate it shares, such as a deployment's base model, or its own
    // explicit rate, which wins. Usage estimates, spend limits and Insights
    // only: never debit authority or executable identity, so it is outside
    // the definition digest and changing it never strands an accepted turn.
    listPricingModelId: z.string().min(1).max(256).optional(),
    listPricing: ModelPricingSchema.optional(),
    // An Azure OpenAI deployment priced from `listPricingModelId`: how it is
    // deployed, which sets its rate (see `azureDeploymentPriceBps`). It wins
    // over the deployment type of the route's residency declaration; absent,
    // that declaration decides, and without one the deployment is priced as
    // Global Standard.
    listPricingAzureDeployment: z.enum(CONNECTED_MODEL_AZURE_DEPLOYMENTS).optional(),
    // Where this route processes data, overriding the provider's declaration.
    // Only operator registry providers may declare it; see docs/eu-only-inference.md.
    residency: ModelResidencyDeclaration.optional(),
    // The model on the same provider this one replaces (its id, alias or
    // upstream id): a model policy that includes newer models and allows that
    // model allows this one too. Policy metadata only, outside the definition
    // digest; see `policyPredecessorIdsForModel` for the boundaries it never
    // crosses.
    supersedes: ModelSupersedesSchema.optional(),
    // Reserved normalized contracts are derived by Opengeni in V1. Generic
    // registry JSON must not opt itself into workspace BYOK or reattribute cost.
    credentialSource: z.never().optional(),
    billing: z.never().optional(),
  })
  .superRefine((model, ctx) => {
    if (
      model.capabilities &&
      model.reasoningEffort !== undefined &&
      model.reasoningEffort !== model.capabilities.reasoning.runnable
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["reasoningEffort"],
        message: "legacy reasoningEffort must agree with capabilities.reasoning.runnable",
      });
    }
    if (
      model.capabilities &&
      model.hostedWebSearch !== undefined &&
      model.hostedWebSearch !== model.capabilities.hostedTools.webSearch.runnable
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["hostedWebSearch"],
        message:
          "legacy hostedWebSearch must agree with capabilities.hostedTools.webSearch.runnable",
      });
    }
  });

/** A non-built-in provider declared by the host via OPENGENI_MODEL_PROVIDERS_JSON. */
export const ClaudeSubscriptionIdentity = z
  .object({
    accountUuid: z.union([z.string().uuid(), z.literal("")]),
    deviceId: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export type ClaudeSubscriptionIdentity = z.infer<typeof ClaudeSubscriptionIdentity>;

export const ClaudeSubscriptionCredential = z
  .object({
    version: z.literal(1),
    token: z.string().regex(/^sk-ant-oat[0-9]+-\S+$/),
    identity: ClaudeSubscriptionIdentity,
    oauth: z
      .object({
        refreshToken: z.string().min(1).max(16384),
        expiresAt: z.string().datetime(),
        scopes: z.array(z.string().min(1).max(256)).min(1).max(32),
      })
      .strict()
      .optional(),
  })
  .strict();

export const AnthropicProviderOptions = z.object({
  identity: ClaudeSubscriptionIdentity.optional(),
  // Native connection provenance only; never included in Anthropic request bodies.
  credentialBinding: z
    .object({
      connectionId: z.string().uuid(),
      credentialVersion: z.number().int().positive(),
    })
    .strict()
    .optional(),
  auth: z.enum(["api-key", "oauth"]).default("api-key"),
  cacheTtl: z.enum(["5m", "1h", "off"]).default("5m"),
  maxOutputTokens: z.number().int().positive().default(32000),
  streamIdleTimeoutMs: z.number().int().positive().default(600000),
  /**
   * An organization's several Anthropic API keys, for its Anthropic API
   * connection only: the keys that still have credits, the connection's own
   * key first. Each session keeps one of them (`anthropicApiKeyOrder`).
   * Absent when the organization has one key, which is then `apiKey` alone.
   * The ids are non-secret member ids.
   */
  apiKeys: z
    .array(z.object({ id: z.string().min(1).max(64), apiKey: z.string().min(1) }).strict())
    .max(64)
    .optional(),
});

/**
 * How an organization Azure OpenAI route signs in with Microsoft Entra ID
 * instead of an `api-key`: the organization's own app registration and its
 * client secret, or this deployment's identity (only when the operator
 * enabled it). The runtime turns it into a bearer token per request.
 */
export const AzureEntraProviderCredential = z.discriminatedUnion("source", [
  z
    .object({
      source: z.literal("client_secret"),
      tenantId: z.string().min(1),
      clientId: z.string().min(1),
      clientSecret: z.string().min(1),
    })
    .strict(),
  z.object({ source: z.literal("deployment_identity") }).strict(),
]);

export type AzureEntraProviderCredential = z.infer<typeof AzureEntraProviderCredential>;

/** An Amazon Bedrock route: SigV4 with the AWS SDK default credential chain. */
export const BedrockProviderOptions = z
  .object({
    region: z.string().min(1),
    attributionRoleArn: z.string().min(1).optional(),
  })
  .strict();

export const RegistryProviderSchema = z
  .object({
    kind: RegistryProviderKind.default("api-key"),
    id: z.string().min(1).regex(registryId), // stable provider id, e.g. "fireworks"
    label: z.string().min(1).optional(),
    api: ModelProviderApi.default("chat"),
    anthropic: AnthropicProviderOptions.optional(),
    // Native Claude Messages on Amazon Bedrock; set only by OPENGENI_BEDROCK_*.
    bedrock: BedrockProviderOptions.optional(),
    // Generic OpenAI-compatible stream silence bound; overrides the deployment
    // `modelStreamIdleTimeoutMs` for this provider only.
    streamIdleTimeoutMs: z
      .number()
      .int()
      .positive()
      .max(24 * 60 * 60_000)
      .optional(),
    streamProgressTimeoutMs: z
      .number()
      .int()
      .positive()
      .max(24 * 60 * 60_000)
      .optional(),
    wireProfile: ModelProviderWireProfile.default("openai"),
    baseUrl: z.string().url(),
    apiKey: z.string().optional(), // inline key (pragmatic) ...
    apiKeyEnv: z.string().optional(), // ... OR name of the env var holding the key (preferred)
    // Organization Azure OpenAI only: Microsoft Entra ID instead of a key.
    azureEntra: AzureEntraProviderCredential.optional(),
    // A workspace's or organization's own OpenAI-compatible endpoint only:
    // the header that carries `apiKey`. Omitted means `Authorization: Bearer`.
    compatibleAuthHeader: CompatibleModelAuthHeader.optional(),
    defaultQuery: z.record(z.string(), z.string()).optional(),
    defaultHeaders: z.record(z.string(), z.string()).optional(),
    publicDefaultQueryNames: z.array(z.string().min(1)).optional(),
    publicDefaultHeaderNames: z.array(z.string().min(1)).optional(),
    // Where this provider's models process data unless a model overrides it.
    residency: ModelResidencyDeclaration.optional(),
    // V1 derives these from provider kind. Workspace BYOK is deliberately not a
    // registry switch and requires a separately reviewed encrypted broker.
    credentialSource: z.never().optional(),
    billing: z.never().optional(),
    models: z.array(RegistryModelSchema).min(1),
  })
  .superRefine((provider, ctx) => {
    provider.models.forEach((model, index) => {
      if (model.hostedWebSearchContextSize === undefined) return;
      const hostedSearchEnabled =
        model.capabilities?.hostedTools.webSearch.runnable ?? model.hostedWebSearch ?? false;
      if (provider.api !== "responses" || !hostedSearchEnabled) {
        ctx.addIssue({
          code: "custom",
          path: ["models", index, "hostedWebSearchContextSize"],
          message:
            "hostedWebSearchContextSize requires a Responses route with hosted web search enabled",
        });
      }
    });
    if (!operatorDeclaresResidency(provider.kind)) {
      if (provider.residency !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["residency"],
          message: `${provider.kind} providers use a reviewed built-in residency rule and cannot declare their own`,
        });
      }
      provider.models.forEach((model, index) => {
        if (model.residency !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["models", index, "residency"],
            message: `${provider.kind} providers use a reviewed built-in residency rule and cannot declare their own`,
          });
        }
      });
    }
    if (
      provider.compatibleAuthHeader !== undefined &&
      provider.kind !== "direct-compatible-workspace" &&
      provider.kind !== "direct-compatible-organization"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["compatibleAuthHeader"],
        message: "only a workspace's or organization's own OpenAI-compatible endpoint sets this",
      });
    }
    if (provider.azureEntra !== undefined) {
      if (provider.kind !== "direct-azure-organization") {
        ctx.addIssue({
          code: "custom",
          path: ["azureEntra"],
          message: "only organization Azure OpenAI providers sign in with Microsoft Entra ID",
        });
      }
      if (provider.apiKey !== undefined || provider.apiKeyEnv !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["azureEntra"],
          message: "a provider signs in with Microsoft Entra ID or a key, not both",
        });
      }
    }
    if (provider.kind !== "anonymous") {
      return;
    }
    if (provider.apiKey !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["apiKey"],
        message: "anonymous providers must not declare apiKey",
      });
    }
    if (provider.apiKeyEnv !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["apiKeyEnv"],
        message: "anonymous providers must not declare apiKeyEnv",
      });
    }
    if (provider.defaultHeaders !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["defaultHeaders"],
        message: "anonymous providers must not declare defaultHeaders",
      });
    }
    if (provider.defaultQuery !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["defaultQuery"],
        message: "anonymous providers must not declare defaultQuery",
      });
    }
    if (provider.publicDefaultHeaderNames !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["publicDefaultHeaderNames"],
        message: "anonymous providers must not declare publicDefaultHeaderNames",
      });
    }
    if (provider.publicDefaultQueryNames !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["publicDefaultQueryNames"],
        message: "anonymous providers must not declare publicDefaultQueryNames",
      });
    }
  });

export type RegistryProvider = z.infer<typeof RegistryProviderSchema>;

export type ResidencyDeclaringProvider = {
  id: string;
  kind: RegistryProviderKind | InternalRegistryProvider["kind"];
  baseUrl?: string | undefined;
  residency?: z.output<typeof ModelResidencyDeclaration> | undefined;
  models: readonly {
    id: string;
    upstreamModelId?: string | undefined;
    residency?: z.output<typeof ModelResidencyDeclaration> | undefined;
  }[];
};

export type InternalRegistryProvider = Omit<RegistryProvider, "kind"> & {
  kind: RegistryProviderKind | "openrouter-managed" | "opper-managed";
};

/** Only operator-declared providers (deployment registry) may declare residency. */
export function operatorDeclaresResidency(
  kind: RegistryProviderKind | InternalRegistryProvider["kind"],
): boolean {
  return kind === "api-key" || kind === "anonymous";
}

import type { CompatibleModelAuthHeader, ModelResidencyV1 } from "@opengeni/contracts";
import type { z } from "zod";
import type { ModelPricingScheduleV1 } from "../billing/pricing-schemas";
import type {
  BillingAttributionV1,
  CredentialSourceV1,
  ModelCapabilitiesV1,
  ModelDeploymentV1,
  ModelExecutionLimitsV1,
} from "./capabilities";
import type { ClaudeNativeModelProfile } from "./claude-models";
import type { ConfiguredModelCostClass } from "./cost-classes";
import type {
  ModelProviderApi,
  ModelProviderWireProfile,
  RegistryProviderKind,
} from "./provider-kinds";
import type {
  AnthropicProviderOptions,
  AzureEntraProviderCredential,
  BedrockProviderOptions,
} from "./provider-registry-schema";

/**
 * Runtime-resolved provider (built-in or registry), client-construction-ready.
 * The built-in OpenAI/Azure provider is always present and always "responses";
 * registry providers carry their own base URL / key / wire API. Compaction is
 * not a provider capability: all providers use the same durable plaintext
 * replacement.
 */
export interface ResolvedModelProvider {
  anthropic?: z.infer<typeof AnthropicProviderOptions> | undefined;
  /** Amazon Bedrock route: requests are SigV4-signed instead of carrying `apiKey`. */
  bedrock?: z.infer<typeof BedrockProviderOptions> | undefined;
  id: string; // "openai" | "azure" | registry id
  label: string;
  kind: RegistryProviderKind | "openrouter-managed" | "opper-managed";
  api: ModelProviderApi;
  wireProfile: ModelProviderWireProfile;
  builtin: boolean;
  baseUrl?: string | undefined;
  apiKey?: string | undefined;
  /** Organization Azure OpenAI signed in with Microsoft Entra ID instead of `apiKey`. */
  azureEntra?: AzureEntraProviderCredential | undefined;
  /** An own OpenAI-compatible endpoint: the header that carries `apiKey` (default a bearer). */
  compatibleAuthHeader?: CompatibleModelAuthHeader | undefined;
  defaultQuery?: Record<string, string> | undefined;
  defaultHeaders?: Record<string, string> | undefined;
  publicDefaultQueryNames?: string[] | undefined;
  publicDefaultHeaderNames?: string[] | undefined;
  /** Generic OpenAI-compatible stream silence bound override (ms). */
  streamIdleTimeoutMs?: number | undefined;
  /** Generic OpenAI-compatible keepalive-only progress bound override (ms). */
  streamProgressTimeoutMs?: number | undefined;
  credentialSource: CredentialSourceV1;
  billing: BillingAttributionV1;
}

/** A single exposed model + the provider that serves it. */
export interface ConfiguredModel {
  schemaVersion: 1;
  id: string;
  aliases: string[];
  label: string;
  /** Optional curated compact label for dense UI (e.g. mobile composer). */
  shortLabel?: string | undefined;
  /** Optional HTTPS maker logo; display metadata does not change execution identity. */
  logoUrl?: string | undefined;
  providerId: string;
  providerLabel: string;
  api: ModelProviderApi;
  upstreamModelId: string;
  deployment: ModelDeploymentV1;
  executionLimits: ModelExecutionLimitsV1;
  credentialSource: CredentialSourceV1;
  billing: BillingAttributionV1;
  /** Workspace-facing funding policy, independent of upstream settlement. */
  cost: ConfiguredModelCostClass;
  capabilities: ModelCapabilitiesV1;
  requestPolicy?: {
    gateway: {
      only: [string, ...string[]];
      caching: "auto" | "none";
    };
  };
  pricing?: ModelPricingScheduleV1 | undefined;
  definitionVersion: string;
  /** Where this route processes data, and the evidence. Unknown is never EU. */
  residency: ModelResidencyV1;
  contextWindowTokens?: number | undefined;
  effectiveContextWindowTokens?: number | undefined;
  autoCompactTokenLimit?: number | undefined;
  toolOutputTruncationTokens?: number | undefined;
  reasoningEffort: boolean;
  hostedWebSearch: boolean;
  /** Operator route setting; absent preserves the hosted-search SDK default. */
  hostedWebSearchContextSize?: "low" | "medium" | "high" | undefined;
  /**
   * The complete Claude Messages profile of a Claude model that a live
   * definition names (`liveModelDefinitionFor`). The runtime sends requests
   * by it. Absent: the compiled profile of the upstream model
   * (`claudeNativeModelProfile`), exactly as before live definitions.
   */
  claudeProfile?: ClaudeNativeModelProfile | undefined;
}

/**
 * Whether a resolved route is the deployment-funded OpenRouter free tier: the
 * managed OpenRouter provider, which sends every workspace's requests with the
 * deployment's one OpenRouter key, serving an upstream `:free` variant (the
 * curated catalog admits nothing else). OpenRouter limits free-variant
 * requests per account per minute and per day, so each request on this route
 * spends quota that every turn on the deployment shares. A workspace or
 * organization OpenRouter connection uses its own account and is not this
 * route.
 */
export function isManagedOpenRouterFreeRoute(route: {
  provider: Pick<ResolvedModelProvider, "kind">;
  configured: Pick<ConfiguredModel, "upstreamModelId">;
}): boolean {
  return (
    route.provider.kind === "openrouter-managed" &&
    route.configured.upstreamModelId.endsWith(":free")
  );
}

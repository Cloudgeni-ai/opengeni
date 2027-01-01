import type { ClientModelResidencyV1 } from "@opengeni/contracts";

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type LatencyMode = "standard" | "priority" | "fast" | "ultrafast";

export type ModelCapabilitySupportV1 = "supported" | "unsupported" | "unknown";

export type ModelCapabilityStateV1 = {
  upstream: ModelCapabilitySupportV1;
  runnable: boolean;
};

export type ModelCapabilitiesV1 = {
  reasoning: ModelCapabilityStateV1 & {
    efforts: ReasoningEffort[];
    defaultEffort: ReasoningEffort | null;
    required: boolean;
  };
  functionCalling: ModelCapabilityStateV1;
  structuredOutput: ModelCapabilityStateV1;
  hostedTools: {
    webSearch: ModelCapabilityStateV1;
    xSearch: ModelCapabilityStateV1;
    codeExecution: ModelCapabilityStateV1;
  };
  inputModalities: Array<"text" | "image" | "audio">;
  inputFileMediaTypes?: string[] | undefined;
  outputModalities: Array<"text" | "image" | "audio">;
  transports: {
    sse: ModelCapabilityStateV1;
    responsesWebSocket: ModelCapabilityStateV1;
    realtimeAudio: ModelCapabilityStateV1;
  };
  promptCaching?:
    | (ModelCapabilityStateV1 & {
        mode: "implicit" | "automatic" | "none";
      })
    | undefined;
  latencyModes: Array<{
    id: "standard" | "priority" | "fast" | "ultrafast";
    upstream: ModelCapabilitySupportV1;
    runnable: boolean;
    billingMultiplierBps?: number | undefined;
  }>;
};

export type ModelCredentialSourceV1 =
  | { kind: "deployment"; mechanism: "api_key" | "azure_ad_bearer" | "aws_iam" }
  | {
      kind: "connected_subscription";
      provider: "codex" | "xai" | "claude" | "antigravity" | "cursor";
    }
  | { kind: "workspace_connection"; mechanism: "api_key" }
  | { kind: "organization_connection"; mechanism: "api_key" };

export type ModelBillingAttributionV1 = {
  upstreamPayer: "deployment" | "workspace" | "organization" | "connected_subscription";
  metering: "opengeni_credits" | "external";
};

export type ModelCostClassV1 = "free" | "credits" | "subscription" | "workspace" | "organization";

export type ModelPricingV1 = {
  inputMicrosPerMillionTokens: number;
  cachedInputMicrosPerMillionTokens?: number | undefined;
  cacheWriteMicrosPerMillionTokens?: number | undefined;
  outputMicrosPerMillionTokens: number;
  marginBps?: number | undefined;
};

export type ModelPricingScheduleV1 = {
  default: ModelPricingV1;
  inputTokenTiers?:
    | Array<{
        minimumInputTokens: number;
        pricing: ModelPricingV1;
      }>
    | undefined;
};

/**
 * One model a client may select at send time, plus the provider that serves it.
 * The wire API (`responses` | `chat`) lets a client reason about provider
 * capabilities; the provider id/label drive a picker's grouping. Mirrors the
 * `ClientModel` shape projected into `ClientConfig` by the server.
 */
export type ClientModel = {
  id: string;
  label: string;
  /** Optional curated compact label for dense UI (e.g. mobile composer). */
  shortLabel?: string | undefined;
  /** Optional HTTPS maker logo supplied by the model catalog. */
  logoUrl?: string | undefined;
  /** Provider id (e.g. `openai`, `azure`, or a registry provider id). */
  provider: string;
  providerLabel: string;
  api: "responses" | "chat" | "anthropic-messages";
  source?:
    | "opengeni"
    | "codex"
    | "supergrok"
    | "antigravity"
    | "cursor"
    | "workspace_gateway"
    | "openrouter"
    | undefined;
  contextWindowTokens?: number | undefined;
  schemaVersion?: 1 | undefined;
  aliases?: string[] | undefined;
  deployment?:
    | {
        upstreamModelId: string;
        wireApi: "responses" | "chat" | "anthropic-messages";
      }
    | undefined;
  executionLimits?:
    | {
        contextWindowTokens: number | null;
        effectiveContextWindowTokens: number | null;
        autoCompactTokenLimit: number | null;
        toolOutputTruncationTokens: number | null;
      }
    | undefined;
  credentialSource?: ModelCredentialSourceV1 | undefined;
  billing?: ModelBillingAttributionV1 | undefined;
  cost?: ModelCostClassV1 | undefined;
  /** Local speed controls for a public choice without a model capability record. */
  choiceSpeeds?: LatencyMode[] | undefined;
  capabilities?: ModelCapabilitiesV1 | undefined;
  pricing?: ModelPricingScheduleV1 | undefined;
  definitionVersion?: string | undefined;
  /**
   * Transient availability hint. `reason: "region_restricted"`: the workspace
   * is EU-only and this model's route is not EU by its residency record.
   */
  availability?: ModelAvailabilityV1 | undefined;
  /** Where this route processes data, and how that is known. Absent means unknown, never EU. */
  residency?: ClientModelResidencyV1 | undefined;
};

export type ModelAvailabilityV1 = {
  status: "available" | "unavailable" | "degraded" | "unknown";
  selectable: boolean;
  reason:
    | "missing_credential"
    | "needs_reauth"
    | "credential_not_ready"
    | "not_entitled"
    | "provider_unhealthy"
    | "policy_blocked"
    | "unsupported"
    | "credits_disabled"
    | "region_restricted"
    | null;
  checkedAt: string | null;
};

export type ModelCredentialReadinessV1 = {
  status: "ready" | "not_ready" | "error";
  reason:
    | "missing_credential"
    | "needs_reauth"
    | "prerequisites_missing"
    | "resolver_error"
    | "observation_stale"
    | null;
  basis: "configuration" | "connection" | "resolver";
  checkedAt: string | null;
};

export type WorkspaceModelCatalogModel = ClientModel & {
  /** Workspace preference, separate from immutable model execution limits. */
  compactionPolicy?:
    | {
        defaultTokens: number;
        /** This workspace's own limit; null follows the organization's or the model's default. */
        overrideTokens: number | null;
        /** The organization's limit this workspace follows while it sets none. */
        organizationTokens?: number | null | undefined;
        effectiveTokens: number;
        minimumTokens: number;
        maximumTokens: number;
      }
    | undefined;
  credentialReadiness: ModelCredentialReadinessV1;
  creditFunding?: "promotional" | "general" | "unavailable" | undefined;
  /**
   * Set on the person's own subscription models while the organization's plan
   * doesn't include them: the plan they need. Absent when the model can run,
   * and from older servers.
   */
  requiredPlan?: OwnSubscriptionPlan | undefined;
  /**
   * Exact verdict of the policy the workspace runs with (its own lists within
   * its organization's, and its credit switch), without exposing provider
   * identity.
   */
  policyAllowed?: boolean | undefined;
  /**
   * False when the organization's allowlist, a ceiling the workspace's own
   * list can't widen, excludes the model. Absent when the organization allows
   * every model, and from older servers. Ignores the credit switch.
   */
  organizationAllowed?: boolean | undefined;
  /**
   * The older models on the same route this model is a newer version of,
   * nearest first, as the catalog declares them. A model list that includes
   * newer models and lists one of them allows this model too. Absent when
   * none, and from older servers.
   */
  newerVersionOf?: string[] | undefined;
  availability: ModelAvailabilityV1;
};

/**
 * The plan an organization needs before its own subscriptions run, from the
 * plan catalog: its key, name and monthly USD price in micros (null when
 * custom-priced).
 */
export type OwnSubscriptionPlan = {
  key: string;
  label: string;
  monthlyPriceMicros: number | null;
};

/** Why a new chat or scheduled task without an explicit model gets its default. */
export type DefaultModelSelectionSource =
  | "workspace"
  | "organization"
  | "subscription"
  | "credits"
  | "deployment";

export type DefaultModelSelection = {
  model: string;
  reasoningEffort: ReasoningEffort;
  source: DefaultModelSelectionSource;
};

export type WorkspaceModelCatalogResponse = {
  models: WorkspaceModelCatalogModel[];
  /** Default for new chats and scheduled tasks that name no model. */
  defaultSelection?: DefaultModelSelection | undefined;
  /**
   * The default this workspace would use once its organization holds an
   * Opengeni credit balance. Null when the deployment does not bill credits.
   */
  creditsSelection?: DefaultModelSelection | null | undefined;
  /**
   * Present while the organization's plan doesn't include its own
   * subscriptions: the plan that does. Absent when they can run, and from
   * older servers.
   */
  ownSubscriptionPlan?: OwnSubscriptionPlan | undefined;
  /**
   * Whether model pickers show only the newest version of each model for the
   * caller: their own choice, else their organization's default. Absent from
   * older servers; treat as false.
   */
  newestModelVersionsOnly?: boolean | undefined;
};

/**
 * The signed-in person's own model picker choice: true or false, or null to
 * follow their organization's default.
 */
export type ModelPickerPreferences = {
  newestModelVersionsOnly: boolean | null;
};

export type UpdateModelPickerPreferencesRequest = ModelPickerPreferences;

/**
 * A custom model's own live model definition: what the runtime uses for the
 * model (limits, reasoning efforts and default, capabilities, Claude wire
 * features, labels), over the deployment's definition and the compiled
 * profile of the same model. Every field is optional; an omitted field keeps
 * the model's own value. The server refuses an inconsistent definition (for
 * example a compaction limit at or above the context window).
 */
export type CustomModelDefinition = {
  label?: string | undefined;
  shortLabel?: string | undefined;
  logoUrl?: string | undefined;
  contextWindowTokens?: number | undefined;
  effectiveContextWindowTokens?: number | undefined;
  autoCompactTokenLimit?: number | undefined;
  toolOutputTruncationTokens?: number | undefined;
  /** Claude models only: the model's own output limit. */
  maxOutputTokens?: number | undefined;
  /** A complete `ModelCapabilitiesV1` declaration that replaces the model's own. */
  capabilities?: Record<string, unknown> | undefined;
  /** The reasoning efforts the model accepts, lowest first (empty: none). */
  reasoningEfforts?: ReasoningEffort[] | undefined;
  defaultReasoningEffort?: ReasoningEffort | null | undefined;
  /** Claude models only: the Claude Messages features the model supports. */
  claude?:
    | {
        prefixBoundThinking?: boolean | undefined;
        progressUpdates?: boolean | undefined;
        conversationSystemMessages?: boolean | undefined;
      }
    | undefined;
};

/** Set (or with null, clear) a custom model's own live definition. */
export type SetCustomModelDefinitionRequest = {
  expectedVersion: number;
  definition: CustomModelDefinition | null;
};

export type WorkspaceGatewayCustomModel = {
  id: string;
  upstreamModelId: string;
  label: string | null;
  /** The model's own live definition; null or omitted when it has none. */
  definition?: CustomModelDefinition | null | undefined;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type WorkspaceGatewayCustomModelsResponse = {
  models: WorkspaceGatewayCustomModel[];
};

export type CreateWorkspaceGatewayCustomModelRequest = {
  operationId: string;
  upstreamModelId: string;
  label?: string | undefined;
  /** The model's own live definition (see `CustomModelDefinition`). */
  definition?: CustomModelDefinition | undefined;
};

export type DeleteWorkspaceGatewayCustomModelRequest = {
  expectedVersion: number;
  operationId: string;
};

export type WorkspaceOpenRouterCustomModel = WorkspaceGatewayCustomModel;

export type WorkspaceOpenRouterCustomModelsResponse = {
  models: WorkspaceOpenRouterCustomModel[];
};

export type CreateWorkspaceOpenRouterCustomModelRequest = CreateWorkspaceGatewayCustomModelRequest;

export type DeleteWorkspaceOpenRouterCustomModelRequest = DeleteWorkspaceGatewayCustomModelRequest;

export type WorkspaceOpperCustomModel = WorkspaceGatewayCustomModel;

export type WorkspaceOpperCustomModelsResponse = {
  models: WorkspaceOpperCustomModel[];
};

export type CreateWorkspaceOpperCustomModelRequest = CreateWorkspaceGatewayCustomModelRequest;

export type DeleteWorkspaceOpperCustomModelRequest = DeleteWorkspaceGatewayCustomModelRequest;

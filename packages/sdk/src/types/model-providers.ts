import type {
  CreateWorkspaceGatewayCustomModelRequest,
  DeleteWorkspaceGatewayCustomModelRequest,
  ReasoningEffort,
  WorkspaceGatewayCustomModel,
} from "./models";

/** Model connection kinds that carry a per-connection access policy. */
export type ModelConnectionAccessKind =
  | "codex"
  | "supergrok"
  | "vercel_gateway"
  | "openrouter"
  | "anthropic"
  | "claude_subscription"
  | "opper"
  | "openai"
  | "azure_openai"
  | "openai_compatible";

export type OrganizationModelProviderKind =
  | "vercel_gateway"
  | "openrouter"
  | "anthropic"
  | "claude_subscription"
  | "opper"
  /** The organization's ElevenLabs key, for Eleven Realtime voices. */
  | "elevenlabs"
  | "openai"
  | "azure_openai";

/** Organization providers whose key runs models, with custom models to choose. */
export type OrganizationModelCatalogProviderKind = Exclude<
  OrganizationModelProviderKind,
  "elevenlabs"
>;

export type OrganizationModelProviderConnection = {
  providerKind: OrganizationModelProviderKind;
  status: "active" | "revoked";
  version: number;
  /** Azure OpenAI only: the non-secret `https://<resource>.openai.azure.com/openai/v1` endpoint. */
  endpoint?: string | undefined;
  /** Azure OpenAI only: how the connection signs in. */
  authMethod?: OrganizationModelProviderAuthMethod | undefined;
  createdAt: string;
  updatedAt: string;
};

/**
 * How an organization connection signs in: an API key, or for Azure OpenAI
 * Microsoft Entra ID as the organization's own app or this deployment's
 * identity (only when the deployment operator offers it).
 */
export type OrganizationModelProviderAuthMethod =
  | "api_key"
  | "entra_client_secret"
  | "entra_deployment_identity";

/** Azure OpenAI only: a Microsoft Entra ID sign-in sent instead of `apiKey`. */
export type OrganizationModelProviderEntraAuthentication =
  | { method: "entra_client_secret"; tenantId: string; clientId: string; clientSecret: string }
  | { method: "entra_deployment_identity" };

export type UpsertOrganizationModelProviderConnectionRequest = {
  operationId: string;
  expectedVersion?: number | undefined;
  /** The provider key. Send it, or `authentication`, not both. */
  apiKey?: string | undefined;
  /** Azure OpenAI only: sign in with Microsoft Entra ID instead of `apiKey`. */
  authentication?: OrganizationModelProviderEntraAuthentication | undefined;
  /** Required for `azure_openai` (its resource endpoint); refused for every other kind. */
  endpoint?: string | undefined;
  claudeIdentity?: { accountUuid: string; deviceId: string } | undefined;
};

export type RevokeOrganizationModelProviderConnectionRequest = {
  operationId: string;
  expectedVersion: number;
};

/**
 * An administrator's own list rate for a connected model, in USD micros
 * (1 USD = 1,000,000) per 1M tokens. Without a cached-input rate, cached
 * input is priced as input.
 */
export type ConnectedModelListPricing = {
  inputMicrosPerMillionTokens: number;
  cachedInputMicrosPerMillionTokens?: number | undefined;
  cacheWriteMicrosPerMillionTokens?: number | undefined;
  outputMicrosPerMillionTokens: number;
};

/**
 * What a connected model's usage costs, for usage estimates, spend limits
 * and Insights (never a charge): the catalogue model whose list rate it
 * shares, such as an Azure deployment's base model, or an explicit rate.
 */
export type ConnectedModelListPrice =
  | {
      basis: "model";
      modelId: string;
      /**
       * Azure OpenAI deployments only: how the deployment is deployed, which
       * sets its price. Global Standard is the catalogue rate; Data Zone
       * Standard costs more; Regional Standard has no verified rate for most
       * models. Absent means Global Standard.
       */
      azureDeployment?: ConnectedModelAzureDeployment | undefined;
    }
  | { basis: "custom"; pricing: ConnectedModelListPricing };

export type ConnectedModelAzureDeployment = "global" | "data_zone_us" | "data_zone_eu" | "regional";

export type OrganizationProviderCustomModel = WorkspaceGatewayCustomModel & {
  /** `chat` or (OpenAI and Azure OpenAI only) `embedding`. */
  kind?: OrganizationCustomModelKind | undefined;
  /**
   * OpenAI, Azure OpenAI and OpenAI-compatible models only (their providers
   * report no cost): the price the model was given, or null.
   */
  listPrice?: ConnectedModelListPrice | null | undefined;
  /**
   * OpenAI, Azure OpenAI and OpenAI-compatible models only: whether its usage
   * gets a cost estimate. False means its calls are recorded as unpriced and
   * spend limits can't count them.
   */
  listPriceKnown?: boolean | undefined;
};

export type OrganizationProviderCustomModelsResponse = {
  models: OrganizationProviderCustomModel[];
  /** OpenAI and Azure OpenAI only: catalogue models with a known list rate to price a model like. */
  priceBasisModelIds?: string[] | undefined;
};

/** Set or clear (null) what an organization model's usage costs. */
export type SetOrganizationCustomModelListPriceRequest = {
  expectedVersion: number;
  listPrice: ConnectedModelListPrice | null;
};

/**
 * Set or clear (null) what a workspace model key's model costs. Its price is
 * not part of the key's version, so no version is expected.
 */
export type SetWorkspaceModelKeyListPriceRequest = {
  listPrice: ConnectedModelListPrice | null;
};

/** Catalogue models with a known list rate that a connected model can be priced like. */
export type ModelPriceBasisModelsResponse = {
  priceBasisModelIds: string[];
};

/**
 * A model the deployment itself configures (its built-in OpenAI or Azure
 * OpenAI route, or a deployment registry provider), with the price the
 * organization gave it. The organization's price is used only while the
 * deployment leaves the model unpriced (`deploymentPriced: false`), for usage
 * estimates, Insights, task limits and allowances; it is never a charge.
 */
export type OrganizationDeploymentModel = {
  /** The product model id, such as an Azure deployment name. */
  id: string;
  label: string;
  upstreamModelId: string;
  /** Served by Azure OpenAI: a base-model price may name a deployment type. */
  azureOpenAI: boolean;
  /** The deployment prices the model itself, so the organization's price is not used. */
  deploymentPriced: boolean;
  /** The organization's price, or null. */
  listPrice: ConnectedModelListPrice | null;
  /** Whether the model's usage gets a cost estimate. */
  listPriceKnown: boolean;
  /** The version a price change names; 0 when the organization never priced it. */
  version: number;
};

export type OrganizationDeploymentModelsResponse = {
  models: OrganizationDeploymentModel[];
  /** Catalogue models with a known list rate that a model can be priced from. */
  priceBasisModelIds: string[];
};

/**
 * Set or clear (null) what the organization's usage of a deployment model
 * costs. `expectedVersion` is the model's `version` as last read (0 before
 * its first price).
 */
export type SetOrganizationDeploymentModelListPriceRequest = {
  expectedVersion: number;
  listPrice: ConnectedModelListPrice | null;
};

/** What an organization custom model serves: chat (agents, chat completions) or embeddings. */
export type OrganizationCustomModelKind = "chat" | "embedding";

export type CreateOrganizationProviderCustomModelRequest =
  CreateWorkspaceGatewayCustomModelRequest & {
    /**
     * Defaults to `chat`. `embedding` (OpenAI and Azure OpenAI only) adds an
     * embeddings model or deployment that serves the embeddings endpoint and
     * is never offered to agents or chat completions.
     */
    kind?: OrganizationCustomModelKind | undefined;
  };

export type DeleteOrganizationProviderCustomModelRequest = DeleteWorkspaceGatewayCustomModelRequest;

/**
 * The reasoning levels a model on an OpenAI-compatible endpoint accepts as
 * `reasoning_effort`, lowest first, and the one it uses by default.
 */
export type CompatibleModelReasoning = {
  efforts: ReasoningEffort[];
  defaultEffort: ReasoningEffort;
};

/**
 * One model of an organization's OpenAI-compatible endpoint. `reasoning` is
 * null when it declares no reasoning levels: chats then offer no reasoning
 * choice and send no `reasoning_effort`.
 */
export type OrganizationCompatibleEndpointModel = OrganizationProviderCustomModel & {
  reasoning: CompatibleModelReasoning | null;
};

/**
 * An organization's own OpenAI-compatible endpoint: an organization model
 * account like its OpenAI key, of which it can connect several. Its key is
 * write-only; its base URL, API format and name are non-secret.
 */
export type OrganizationCompatibleEndpoint = {
  id: string;
  status: "active" | "revoked";
  version: number;
  /** The base URL, usually ending in `/v1`. */
  baseUrl: string;
  /** `chat` for Chat Completions, `responses` for the Responses API. */
  api: "chat" | "responses";
  label: string | null;
  /** Whether requests carry an API key; false for an endpoint that needs none. */
  hasKey: boolean;
  /** The endpoint's active models. */
  models: OrganizationCompatibleEndpointModel[];
  createdAt: string;
  updatedAt: string;
};

export type OrganizationCompatibleEndpointsResponse = {
  endpoints: OrganizationCompatibleEndpoint[];
  /** Catalogue models with a known list rate that a model can be priced like. */
  priceBasisModelIds?: string[] | undefined;
};

/**
 * One API key of an organization's Anthropic API connection, which can hold
 * several. The connection's own key is the first; each session keeps one key
 * while it serves. Never includes the key itself.
 */
export type OrganizationAnthropicApiKey = {
  id: string;
  /** Null for the connection's own key. */
  label: string | null;
  /** Whether this is the connection's own key (replaced or disconnected with the connection). */
  connectionKey: boolean;
  /** The Anthropic organization the key belongs to, when known. */
  anthropicOrganizationId: string | null;
  /** When Anthropic refused the key because its organization is out of credits; null while it serves. */
  creditRefusedAt: string | null;
  createdAt: string;
};

export type OrganizationAnthropicApiKeysResponse = {
  connectionVersion: number;
  keys: OrganizationAnthropicApiKey[];
};

/** Add a further key; the API checks it with Anthropic's free model listing first. */
export type AddOrganizationAnthropicApiKeyRequest = {
  apiKey: string;
  label: string;
};

export type UpdateOrganizationAnthropicApiKeyRequest = {
  label: string;
};

/**
 * Connect an endpoint with its first model; the API checks it with a short
 * test request first. Without `reasoning`, the model's levels are read from
 * the endpoint's model listing when it publishes them; `null` declares none.
 * Omit `apiKey` for an endpoint that needs none (a local Ollama or LM Studio
 * server): its requests then carry no Authorization header.
 */
export type CreateOrganizationCompatibleEndpointRequest = {
  operationId: string;
  baseUrl: string;
  apiKey?: string | undefined;
  model: string;
  api?: "chat" | "responses" | undefined;
  label?: string | undefined;
  reasoning?: CompatibleModelReasoning | null | undefined;
};

/** Replace an endpoint's key, add one, or with an empty `apiKey` stop sending one. */
export type ReplaceOrganizationCompatibleEndpointKeyRequest = {
  operationId: string;
  expectedVersion: number;
  apiKey: string;
};

/** Add a model to an endpoint; `reasoning` works as when connecting the endpoint. */
export type CreateOrganizationCompatibleEndpointModelRequest = {
  operationId: string;
  upstreamModelId: string;
  reasoning?: CompatibleModelReasoning | null | undefined;
};

/**
 * Set one endpoint model's reasoning levels: given levels, `null` for none,
 * or omitted to read them again from the endpoint's model listing.
 */
export type SetOrganizationCompatibleEndpointModelReasoningRequest = {
  expectedVersion: number;
  reasoning?: CompatibleModelReasoning | null | undefined;
};

export type ModelConnectionAccessPolicy = {
  allowedModels: string[] | null;
  /**
   * The shared workspaces that may use the account; null for every shared
   * workspace, including new ones. A workspace's own account always keeps
   * serving its workspace. On a workspace's own route this is the list of
   * workspaces it serves, and only workspaces the caller also administers
   * can be added.
   */
  allowedWorkspaces: string[] | null;
  allowPersonalWorkspaces: boolean;
  /**
   * The chosen people (organization membership ids), or null when the account
   * is not limited to people. Requires `allowedWorkspaces: []` and
   * `allowPersonalWorkspaces: false`.
   */
  allowedPeople?: string[] | null;
  /** Explicit owner consent to share a personal subscription with the organization. */
  sharePersonal?: true;
  /**
   * Explicit consent to make a workspace's own account the organization's, so
   * that workspace's admins no longer manage it. Required on the organization
   * route before it can serve every shared workspace, Personal workspaces or
   * chosen people.
   */
  moveToOrganization?: true;
  version: number;
};

export type ModelConnectionAccessResponse = {
  policy: ModelConnectionAccessPolicy;
  models: Array<{ id: string; label: string }>;
  workspaces: Array<{ id: string; name: string }>;
  personalWorkspacesSupported: boolean;
  /** The account can be limited to chosen people. */
  peopleSupported?: boolean;
  /** Active members of the organization an administrator can choose. */
  people?: Array<{ id: string; name: string | null; email: string | null }>;
  /** Workspaces that use the account as their own; they always keep it for workspace choices. */
  localWorkspaceIds?: string[];
  /** The workspace whose administrators also manage the account, if any. */
  managedByWorkspaceId?: string | null;
  personalSharingSupported?: boolean;
};

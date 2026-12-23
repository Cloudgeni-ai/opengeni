import type { ConnectionAccessTarget } from "@/components/connection-access-settings";
import type { ClaudeUsageState } from "@/components/models/claude-usage";
import { ORGANIZATION_PROVIDER_META } from "@/components/models/provider-metadata";
import type {
  OrganizationModelProviderAuthMethod,
  OrganizationModelProviderEntraAuthentication,
} from "@opengeni/contracts";
import type { ModelProviderId } from "@opengeni/react/app/components/models/models-ui";
import type { AnalyticsAction } from "@opengeni/react/ui/analytics-actions";
import type { ChatClient, ConnectionMetadata, WorkspaceGatewayCustomModel } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import type { ReactNode, RefObject } from "react";

// Workspace API-key providers (Vercel AI Gateway, OpenRouter, Opper) for Settings >
// Models: the connection and custom models (useProviderConnection), the list
// row, the provider's own page, the Replace credential prompt and the Connect page.

export type WorkspaceProviderCustomModel = WorkspaceGatewayCustomModel;

export const EMPTY_CONNECTIONS: ConnectionMetadata[] = [];

export const EMPTY_CUSTOM_MODELS: WorkspaceProviderCustomModel[] = [];

type CustomModelCreateRequest = {
  operationId: string;
  upstreamModelId: string;
  label?: string;
};

type CustomModelDeleteRequest = {
  expectedVersion: number;
  operationId: string;
};

export type ProviderConnectionConfig = {
  id: "vercel-ai-gateway" | "openrouter" | "opper" | "anthropic" | "claude_subscription";
  providerDomain: string;
  credentialRole: string;
  credentialLabel: string;
  readinessProvider: string;
  title: string;
  provider: "vercel" | "openrouter" | "opper" | "anthropic" | "claude_subscription";
  billedTo: string;
  analyticsAction?: AnalyticsAction;
  /** One sentence under the name, for the not-connected row and the Connect page. */
  summary: string;
  /** Where to get a key. */
  keyHelp: string;
  credentialLabelText?: string;
  billingDescription: string;
  connectionManagerDescription: string;
  keyAriaLabel: string;
  keyPlaceholder: (connected: boolean) => string;
  customModelsHeading: string;
  customModelsDescription: string;
  customModelInputAriaLabel: string;
  customModelPlaceholder: string;
  customModelConnectedHelp: string;
  customModelDisconnectedHelp: string;
  emptyCustomModelsDescription: string;
  readyModelDescription: string;
  waitingModelDescription: string;
  unavailableModelDescription: string;
  modelToastName: string;
  listCustomModels: (
    client: ChatClient<OpenGeniBrowserClient>,
    workspaceId: string,
  ) => Promise<{ models: WorkspaceProviderCustomModel[] }>;
  createCustomModel: (
    client: ChatClient<OpenGeniBrowserClient>,
    workspaceId: string,
    request: CustomModelCreateRequest,
  ) => Promise<WorkspaceProviderCustomModel>;
  deleteCustomModel: (
    client: ChatClient<OpenGeniBrowserClient>,
    workspaceId: string,
    customModelId: string,
    request: CustomModelDeleteRequest,
  ) => Promise<void>;
};

const GATEWAY_DOMAIN = "ai-gateway.vercel.sh";

const GATEWAY_ROLE = "vercel_ai_gateway";

const OPENROUTER_DOMAIN = "openrouter.ai";

const OPENROUTER_ROLE = "openrouter";

const OPPER_DOMAIN = "api.opper.ai";

const OPPER_ROLE = "opper";

export const VERCEL_AI_GATEWAY_CONFIG: ProviderConnectionConfig = {
  id: "vercel-ai-gateway",
  providerDomain: GATEWAY_DOMAIN,
  credentialRole: GATEWAY_ROLE,
  credentialLabel: "Vercel AI Gateway",
  readinessProvider: "workspace-gateway",
  title: "Vercel AI Gateway",
  provider: "vercel",
  billedTo: "Your Vercel account",
  analyticsAction: "connect_ai_gateway",
  summary: "Use models through your Vercel account, billed to Vercel.",
  keyHelp: "Create one in Vercel under AI Gateway, then API keys.",
  billingDescription:
    "Use models through this workspace's Vercel account. The workspace's Vercel account is billed directly instead of using Opengeni credits.",
  connectionManagerDescription:
    "Members with connection-management access manage this Vercel AI Gateway connection.",
  keyAriaLabel: "Vercel AI Gateway key",
  keyPlaceholder: (connected) =>
    connected ? "Replace Vercel AI Gateway key" : "Vercel AI Gateway key",
  customModelsHeading: "Custom models",
  customModelsDescription:
    "Add an exact Vercel model slug. Opengeni uses the Gateway's routing and does not inspect or pin a provider for custom entries.",
  customModelInputAriaLabel: "Vercel AI Gateway model slug",
  customModelPlaceholder: "anthropic/claude-sonnet-4.6",
  customModelConnectedHelp: "The model becomes selectable when workspace policy allows it.",
  customModelDisconnectedHelp:
    "You can configure models now; they become selectable after you connect the Gateway.",
  emptyCustomModelsDescription:
    "No custom model slugs yet. The curated Gateway models remain available separately.",
  readyModelDescription: "Ready through Your Gateway",
  waitingModelDescription: "Waiting for a Gateway connection",
  unavailableModelDescription: "Gateway connection status unavailable",
  modelToastName: "Gateway model",
  listCustomModels: (client, workspaceId) => client.listWorkspaceGatewayCustomModels(workspaceId),
  createCustomModel: (client, workspaceId, request) =>
    client.createWorkspaceGatewayCustomModel(workspaceId, request),
  deleteCustomModel: (client, workspaceId, customModelId, request) =>
    client.deleteWorkspaceGatewayCustomModel(workspaceId, customModelId, request),
};

export const OPENROUTER_CONFIG: ProviderConnectionConfig = {
  id: "openrouter",
  providerDomain: OPENROUTER_DOMAIN,
  credentialRole: OPENROUTER_ROLE,
  credentialLabel: "OpenRouter",
  readinessProvider: "workspace-openrouter",
  title: "OpenRouter",
  provider: "openrouter",
  billedTo: "Your OpenRouter account",
  analyticsAction: "connect_openrouter",
  summary: "Use models through your OpenRouter account, billed to OpenRouter.",
  keyHelp: "Create one on openrouter.ai under Keys.",
  billingDescription:
    "Use models through this workspace's OpenRouter account. The workspace's OpenRouter account is billed directly. This is separate from any OpenRouter models this deployment provides.",
  connectionManagerDescription:
    "Members with connection-management access manage this workspace OpenRouter connection.",
  keyAriaLabel: "OpenRouter API key",
  keyPlaceholder: (connected) => (connected ? "Replace OpenRouter API key" : "OpenRouter API key"),
  customModelsHeading: "Custom models",
  customModelsDescription:
    "Add an exact OpenRouter model slug for this workspace account. Deployment-provided OpenRouter models remain separate.",
  customModelInputAriaLabel: "OpenRouter model slug",
  customModelPlaceholder: "anthropic/claude-sonnet-4.6",
  customModelConnectedHelp: "The model becomes selectable when workspace policy allows it.",
  customModelDisconnectedHelp:
    "You can configure models now; they become selectable after you connect OpenRouter.",
  emptyCustomModelsDescription:
    "No custom model slugs yet. Deployment-provided OpenRouter models remain available separately.",
  readyModelDescription: "Ready through workspace OpenRouter",
  waitingModelDescription: "Waiting for an OpenRouter connection",
  unavailableModelDescription: "OpenRouter connection status unavailable",
  modelToastName: "OpenRouter model",
  listCustomModels: (client, workspaceId) =>
    client.listWorkspaceOpenRouterCustomModels(workspaceId),
  createCustomModel: (client, workspaceId, request) =>
    client.createWorkspaceOpenRouterCustomModel(workspaceId, request),
  deleteCustomModel: (client, workspaceId, customModelId, request) =>
    client.deleteWorkspaceOpenRouterCustomModel(workspaceId, customModelId, request),
};

export const OPPER_CONFIG: ProviderConnectionConfig = {
  id: "opper",
  providerDomain: OPPER_DOMAIN,
  credentialRole: OPPER_ROLE,
  credentialLabel: "Opper",
  readinessProvider: "workspace-opper",
  title: "Opper",
  provider: "opper",
  billedTo: "Your Opper account",
  analyticsAction: "connect_opper",
  summary: "Use models through your Opper account, billed to Opper.",
  keyHelp: "Create one at platform.opper.ai under API keys.",
  billingDescription:
    "Use models through this workspace's Opper account. The workspace's Opper account is billed directly. This is separate from any Opper models this deployment provides.",
  connectionManagerDescription:
    "Members with connection-management access manage this workspace Opper connection.",
  keyAriaLabel: "Opper API key",
  keyPlaceholder: (connected) => (connected ? "Replace Opper API key" : "Opper API key"),
  customModelsHeading: "Custom models",
  customModelsDescription:
    "Add an exact Opper model id for this workspace account: a pool such as gemini-3.8-flash or a pinned route such as aws/claude-opus-5-5. Deployment-provided Opper models remain separate.",
  customModelInputAriaLabel: "Opper model id",
  customModelPlaceholder: "aws/claude-opus-5-5",
  customModelConnectedHelp: "The model becomes selectable when workspace policy allows it.",
  customModelDisconnectedHelp:
    "You can configure models now; they become selectable after you connect Opper.",
  emptyCustomModelsDescription:
    "No custom model ids yet. Deployment-provided Opper models remain available separately.",
  readyModelDescription: "Ready through workspace Opper",
  waitingModelDescription: "Waiting for an Opper connection",
  unavailableModelDescription: "Opper connection status unavailable",
  modelToastName: "Opper model",
  listCustomModels: (client, workspaceId) => client.listWorkspaceOpperCustomModels(workspaceId),
  createCustomModel: (client, workspaceId, request) =>
    client.createWorkspaceOpperCustomModel(workspaceId, request),
  deleteCustomModel: (client, workspaceId, customModelId, request) =>
    client.deleteWorkspaceOpperCustomModel(workspaceId, customModelId, request),
};

function claudeWorkspaceConfig(
  kind: "anthropic" | "claude_subscription",
): ProviderConnectionConfig {
  const meta = ORGANIZATION_PROVIDER_META[kind];
  return {
    ...meta,
    id: kind,
    provider: kind,
    providerDomain: "api.anthropic.com",
    credentialRole: kind,
    credentialLabel: meta.title,
    readinessProvider:
      kind === "anthropic" ? "workspace-anthropic" : "workspace-claude-subscription",
    billedTo:
      kind === "anthropic"
        ? "The workspace's Anthropic API account"
        : "The connected Claude subscription",
    billingDescription:
      kind === "anthropic"
        ? "Anthropic bills this workspace connection's API account."
        : "Calls use this workspace connection's Claude subscription limits.",
    connectionManagerDescription:
      "Members with connection-management access manage this workspace connection.",
    keyPlaceholder: () => (kind === "anthropic" ? "sk-ant-…" : "sk-ant-oat…"),
    customModelsDescription:
      "Choose models for this workspace. Availability depends on the connected account.",
    customModelConnectedHelp:
      "The model becomes selectable when workspace and connection access allow it.",
    customModelDisconnectedHelp:
      "Add models now; they become selectable after you connect this account.",
    emptyCustomModelsDescription: "Add a Claude model to make it available in this workspace.",
    listCustomModels: (client, workspaceId) =>
      client.listWorkspaceClaudeCustomModels(workspaceId, kind),
    createCustomModel: (client, workspaceId, request) =>
      client.createWorkspaceClaudeCustomModel(workspaceId, kind, request),
    deleteCustomModel: (client, workspaceId, modelId, request) =>
      client.deleteWorkspaceClaudeCustomModel(workspaceId, kind, modelId, request),
  };
}

export function isProviderConnection(
  connection: ConnectionMetadata,
  config: ProviderConnectionConfig,
): boolean {
  return (
    connection.subjectId === null &&
    connection.providerDomain === config.providerDomain &&
    connection.kind === "api_key" &&
    connection.metadata.credentialRole === config.credentialRole
  );
}

export type ProviderConnectionProps = {
  workspaceId: string;
  canManageConnection: boolean;
  canManageCustomModels: boolean;
  /**
   * Change which models the key may serve ("Models it can serve"), a workspace
   * setting. Defaults to `canManageCustomModels`; a member who adds custom
   * models but doesn't manage settings passes false.
   */
  canManageAccess?: boolean | undefined;
  onConnectionChange?: (() => void) | undefined;
  enabled?: boolean;
  /** Reuse model management with an independently managed subscription pool. */
  catalogConnection?: { connected: boolean; loaded: boolean; error: Error | null };
};

export const PROVIDER_CONNECTION_CONFIGS = {
  vercel: VERCEL_AI_GATEWAY_CONFIG,
  openrouter: OPENROUTER_CONFIG,
  opper: OPPER_CONFIG,
  anthropic: claudeWorkspaceConfig("anthropic"),
  claude_subscription: claudeWorkspaceConfig("claude_subscription"),
} as const;

export type ProviderConnection = ProviderConnectionView;

/** Presentation of an API-key provider, shared by workspace and organization scope. */
export type ProviderPresentation = Pick<
  ProviderConnectionConfig,
  | "title"
  | "summary"
  | "keyHelp"
  | "credentialLabelText"
  | "keyAriaLabel"
  | "customModelsHeading"
  | "customModelsDescription"
  | "customModelInputAriaLabel"
  | "customModelPlaceholder"
  | "emptyCustomModelsDescription"
  | "readyModelDescription"
  | "waitingModelDescription"
  | "unavailableModelDescription"
  | "modelToastName"
  | "connectionManagerDescription"
> & {
  /** OpenAI, Azure OpenAI and OpenAI-compatible endpoints use this view at organization scope only. */
  provider: ProviderConnectionConfig["provider"] | "openai" | "azure_openai" | "openai_compatible";
  /** The logo shown for it when that differs from its provider (Vertex AI is a compatible endpoint). */
  mark?: ModelProviderId | undefined;
  /** Where the key is billed, for the page's aside. */
  billedTo: string;
  analyticsAction?: AnalyticsAction | undefined;
  /** A non-secret resource endpoint saved with the key (Azure OpenAI). */
  endpointField?: ProviderEndpointField | undefined;
  /**
   * The first model a new connection serves, asked for on its connect step
   * and checked with the key before anything is saved (OpenAI: a model ID,
   * Azure OpenAI: a deployment name). Providers without it add models later.
   */
  firstModelField?: ProviderFirstModelField | undefined;
  /**
   * The connect step's one sentence when it should read the same wherever
   * the key is connected (organization or one workspace). Falls back to `summary`.
   */
  connectSummary?: string | undefined;
  /**
   * What a fixed, non-secret endpoint is called on the page's aside when it
   * can't be changed with the key (a compatible endpoint's base URL).
   */
  endpointLabel?: string | undefined;
  /** What a custom model is called here: "model", or "deployment" for Azure OpenAI. */
  customModelNoun?: string | undefined;
  /** Custom models can be added only once the key is connected (each is checked against it). */
  customModelsAfterConnect?: string | undefined;
};

/** The endpoint input of a provider that needs one next to its key. */
export interface ProviderEndpointField {
  label: string;
  ariaLabel: string;
  placeholder: string;
  hint: string;
  /** Why the typed endpoint can't be used, or null when it can. */
  validate(value: string): string | null;
  /**
   * Reads an address the provider shows elsewhere (Azure: a Target URI, or
   * the resource's Foundry address) as the endpoint to save, and the model it
   * names, if any. Null when the value isn't such an address.
   */
  read?(value: string): { endpoint: string; model?: string | undefined } | null;
}

/** The first model field of a connect step (see `firstModelField`). */
export interface ProviderFirstModelField {
  label: string;
  hint: string;
  placeholder: string;
  /** Prefilled, for providers with an obvious first choice. */
  initialValue?: string | undefined;
  /** Why the typed model can't be used, or null when it can. */
  validate(value: string): string | null;
}

export interface CustomModelLike {
  id: string;
  upstreamModelId: string;
  version: number;
  label?: string | null | undefined;
}

/**
 * Everything the row and the page need from an API-key provider. The workspace
 * hook (useProviderConnection) and the organization hook
 * (useOrganizationProviderConnection) both return it.
 */
export interface ProviderConnectionView {
  config: ProviderPresentation;
  /** "Workspace" or "Organization": who owns the key. */
  scopeLabel: string;
  organization: boolean;
  accessTarget: ConnectionAccessTarget;
  canManageConnection: boolean;
  canManageCustomModels: boolean;
  /** Change "Models it can serve". */
  canManageAccess: boolean;
  connected: boolean;
  settled: boolean;
  hidden: boolean;
  /** The connection read failed. Shown as advice, its API facts in Technical details. */
  error: Error | null;
  /** The custom models read failed. Shown like `error`. */
  customModelsError: Error | null;
  customModels: readonly CustomModelLike[];
  customModelsLoaded: boolean;
  claudeUsage?: ClaudeUsageState;
  busy: boolean;
  modelSlug: string;
  modelBusy: boolean;
  modelSlugValid: boolean;
  modelSlugExists: boolean;
  modelSlugInvalid: boolean;
  modelSlugHelp: string;
  /**
   * What a new custom model serves, where a model can also be an embeddings
   * model (OpenAI and Azure OpenAI). Absent where every model is a chat model.
   */
  modelKind?: { value: "chat" | "embedding"; set(value: "chat" | "embedding"): void } | undefined;
  /** Replaces the provider's example model id while a different kind is chosen. */
  modelSlugPlaceholder?: string | undefined;
  removingModelId: string | null;
  modelPendingRemoval: CustomModelLike | null;
  modelInputRef: RefObject<HTMLInputElement | null>;
  addWorkflowRef: RefObject<HTMLDivElement | null>;
  removeButtonRefs: RefObject<Map<string, HTMLButtonElement>>;
  removeFocusTargetRef: RefObject<HTMLElement | null>;
  restoreRemovalFocusRef: RefObject<boolean>;
  setModelSlug(value: string): void;
  setModelPendingRemoval(model: CustomModelLike | null): void;
  refreshConnection(): Promise<unknown>;
  refreshCustomModels(): Promise<unknown>;
  /** The non-secret endpoint the connected key uses, for providers that have one. */
  endpoint?: string | undefined;
  /** How the active connection signs in (Azure OpenAI), when it is known. */
  authMethod?: OrganizationModelProviderAuthMethod | undefined;
  /**
   * The ways this connection can sign in, when there is a choice (Azure
   * OpenAI: an API key, a Microsoft Entra app, and this deployment's identity
   * when the operator offers it). Absent for key-only providers.
   */
  signInMethods?: readonly OrganizationModelProviderAuthMethod[] | undefined;
  /**
   * Connects or replaces the credential: the key, or with `authentication`
   * a Microsoft Entra ID sign-in instead, and with `models` the models it
   * serves first, each checked with it before anything is saved. Resolves
   * true once it's saved; on failure it calls `reportError` with why, or
   * toasts when there is none.
   */
  saveKey(
    apiKey: string,
    options?: {
      endpoint?: string | undefined;
      authentication?: OrganizationModelProviderEntraAuthentication | undefined;
      models?: readonly string[] | undefined;
      reportError?: ((message: string) => void) | undefined;
    },
  ): Promise<boolean>;
  /** False when the connection works without a key, so the page offers Add key. */
  hasKey?: boolean | undefined;
  /** Keeps the connection but stops sending a key; resolves true once saved. */
  removeKey?: (() => Promise<boolean>) | undefined;
  /** Resolves true once no active key remains; toasts either way. */
  disconnect(): Promise<boolean>;
  addCustomModel(upstreamModelId?: string): Promise<void>;
  removeCustomModel(model: CustomModelLike): Promise<boolean>;
  /** A second line under a custom model's readiness, such as its reasoning levels. */
  customModelDetail?: ((model: CustomModelLike) => ReactNode) | undefined;
  /** A control before a custom model's Remove button, such as editing its reasoning levels. */
  customModelAction?: ((model: CustomModelLike) => ReactNode) | undefined;
}

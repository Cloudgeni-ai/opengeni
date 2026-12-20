import { ORGANIZATION_PROVIDER_META } from "@/components/models/provider-metadata";
import type { ChatClient } from "@opengeni/sdk";
import { ClaudeSignInPage } from "@/components/models/claude-signin";
import { CLAUDE_MODEL_CHOICES, claudeModelLabel } from "@/components/models/claude-setup";
import { Disclosure } from "@opengeni/react/ui/disclosure";
import {
  ClaudeUsage,
  ClaudeUsageReadout,
  useClaudeUsage,
  type ClaudeUsageState,
} from "@/components/models/claude-usage";
import { trackModelConnection } from "@opengeni/react/app/lib/analytics-observer";
import { beginModelConnectJourney } from "@opengeni/react/app/lib/integration-connect-analytics";

import type { ConnectionMetadata, WorkspaceGatewayCustomModel } from "@opengeni/sdk";
import {
  OrganizationModelProviderEntraAuthentication,
  WORKSPACE_GATEWAY_CUSTOM_MODEL_UPSTREAM_ID_MAX_LENGTH,
  type OrganizationModelProviderAuthMethod,
} from "@opengeni/contracts";
import { OpenGeniApiError, type OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { KeyRoundIcon, Loader2Icon, MinusCircleIcon, PlusIcon, UnplugIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { toast } from "sonner";

import { useAppContext } from "@opengeni/react/app/app-context";
import { ChoiceCard, ChoiceCards } from "@opengeni/react/ui/choice-cards";
import {
  ConnectionAccessFormPage,
  ConnectionAccessRows,
  useConnectionAccess,
  type ConnectionAccessTarget,
} from "@/components/connection-access-settings";
import { FLUSH_DETAIL_PAGE_CLASS } from "@opengeni/react/ui/flush-form-page";
import {
  ModelsFormPage,
  NOT_IN_USE,
  ProviderTile,
  type ModelProviderId,
  useModelsListLabel,
} from "@opengeni/react/app/components/models/models-ui";
import { MoreMenu, RowButton } from "@opengeni/react/ui/page-actions";
import { Button } from "@opengeni/react/ui/button";
import { ConfirmDialog } from "@opengeni/react/ui/confirm-dialog";
import { DestructiveConfirm } from "@opengeni/react/app/components/ui/destructive-confirm";
import {
  DetailAside,
  DetailAsideItem,
  DetailPage,
  DetailPageBody,
  DetailPageHeader,
} from "@opengeni/react/ui/detail-page";
import { DetailSection } from "@opengeni/react/ui/detail-sheet";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { DropdownMenuItem } from "@opengeni/react/ui/dropdown-menu";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { Field, FieldStack, TextInput } from "@opengeni/react/ui/field";
import { FormDialog } from "@opengeni/react/ui/form-dialog";
import { ListRow, ListRowSkeleton } from "@opengeni/react/ui/list-row";
import { SecretInput } from "@/components/ui/secret-field";
import { SettingRow, SettingRowGroup } from "@opengeni/react/ui/setting-row";
import { StatusBadge } from "@opengeni/react/ui/status-badge";
import type { AnalyticsAction } from "@opengeni/react/ui/analytics-actions";
import { apiErrorAdvice, apiErrorDetails, userErrorText } from "@opengeni/react/ui/api-error";
import {
  invalidateSharedQueries,
  peekSharedQuery,
  sharedQueryWriter,
  useSharedQuery,
} from "@opengeni/react/app/lib/shared-query";

// Workspace API-key providers (Vercel AI Gateway, OpenRouter, Opper) for Settings >
// Models: the connection and custom models (useProviderConnection), the list
// row, the provider's own page, the Replace credential prompt and the Connect page.

type WorkspaceProviderCustomModel = WorkspaceGatewayCustomModel;
const EMPTY_CONNECTIONS: ConnectionMetadata[] = [];
const EMPTY_CUSTOM_MODELS: WorkspaceProviderCustomModel[] = [];

type CustomModelCreateRequest = {
  operationId: string;
  upstreamModelId: string;
  label?: string;
};

type CustomModelDeleteRequest = {
  expectedVersion: number;
  operationId: string;
};

type ProviderConnectionConfig = {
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

const VERCEL_AI_GATEWAY_CONFIG: ProviderConnectionConfig = {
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

const OPENROUTER_CONFIG: ProviderConnectionConfig = {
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

const OPPER_CONFIG: ProviderConnectionConfig = {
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

export function useProviderConnection(
  props: ProviderConnectionProps & {
    client: ChatClient<OpenGeniBrowserClient>;
    config: ProviderConnectionConfig;
  },
): ProviderConnectionView & {
  config: ProviderConnectionConfig;
  connection: ConnectionMetadata | null;
  loaded: boolean;
} {
  const client = props.client;
  const config = props.config;
  const enabled = props.enabled !== false;
  const hasCatalogConnection = Boolean(props.catalogConnection);
  // A saved credential is an authoritative replacement for this provider,
  // not a complete workspace connection list when its initial read is pending.
  const connectionsKey = useMemo(
    () => ["model-settings", "workspace-provider-connections", props.workspaceId, config.id],
    [props.workspaceId, config.id],
  );
  const catalogKey = useMemo(
    () => ["model-settings", "workspace-catalog", props.workspaceId],
    [props.workspaceId],
  );
  const customModelsKey = useMemo(
    () => ["model-settings", "workspace-custom-models", props.workspaceId, config.id],
    [props.workspaceId, config.id],
  );
  const connectionQuery = useSharedQuery(
    client,
    connectionsKey,
    async () =>
      (await client.listConnections(props.workspaceId)).filter((candidate) =>
        isProviderConnection(candidate, config),
      ),
    {
      enabled: enabled && !hasCatalogConnection && props.canManageConnection,
      staleTimeMs: 300_000,
    },
  );
  const catalogQuery = useSharedQuery(
    client,
    catalogKey,
    (signal) => client.getWorkspaceModelCatalog(props.workspaceId, { signal }),
    {
      enabled: enabled && !hasCatalogConnection && !props.canManageConnection,
      staleTimeMs: 300_000,
    },
  );
  const customModelsQuery = useSharedQuery(
    client,
    customModelsKey,
    async () => (await config.listCustomModels(client, props.workspaceId)).models,
    { enabled, staleTimeMs: 300_000 },
  );
  const connections = connectionQuery.data ?? EMPTY_CONNECTIONS;
  const customModels = customModelsQuery.data ?? EMPTY_CUSTOM_MODELS;
  const readOnlyConnected =
    catalogQuery.data?.models.some(
      (model) =>
        model.provider === config.readinessProvider && model.credentialReadiness.status === "ready",
    ) ?? false;
  const loaded =
    enabled && !(props.canManageConnection ? connectionQuery.loading : catalogQuery.loading);
  const customModelsLoaded = enabled && !customModelsQuery.loading;
  const error = props.canManageConnection ? connectionQuery.error : catalogQuery.error;
  const customModelsError = customModelsQuery.error;
  const [busy, setBusy] = useState(false);
  const [modelSlug, setModelSlug] = useState("");
  const [modelBusy, setModelBusy] = useState(false);
  const [removingModelId, setRemovingModelId] = useState<string | null>(null);
  const [modelPendingRemoval, setModelPendingRemoval] =
    useState<WorkspaceProviderCustomModel | null>(null);
  const activeRef = useRef(true);
  const contextGeneration = useRef(0);
  const modelInputRef = useRef<HTMLInputElement | null>(null);
  const addWorkflowRef = useRef<HTMLDivElement | null>(null);
  const removeButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const removeFocusTargetRef = useRef<HTMLElement | null>(null);
  const restoreModelInputFocusRef = useRef(false);
  const restoreRemovalFocusRef = useRef(false);
  const pendingModelCreateRef = useRef<{
    upstreamModelId: string;
    operationId: string;
  } | null>(null);
  const pendingModelDeleteOperationsRef = useRef(new Map<string, string>());

  useEffect(() => {
    activeRef.current = true;
    contextGeneration.current += 1;
    setBusy(false);
    setModelBusy(false);
    setRemovingModelId(null);
    setModelPendingRemoval(null);
    setModelSlug("");
    pendingModelCreateRef.current = null;
    pendingModelDeleteOperationsRef.current.clear();
    return () => {
      activeRef.current = false;
      contextGeneration.current += 1;
    };
  }, [
    client,
    props.workspaceId,
    config.id,
    enabled,
    props.canManageConnection,
    props.canManageCustomModels,
    hasCatalogConnection,
  ]);

  const connection = useMemo(() => {
    const providerConnections = connections.filter((candidate) =>
      isProviderConnection(candidate, config),
    );
    return (
      providerConnections.find((candidate) => candidate.status === "active") ??
      providerConnections[0] ??
      null
    );
  }, [config, connections]);
  const connected =
    props.catalogConnection?.connected ??
    (props.canManageConnection ? connection?.status === "active" : readOnlyConnected);

  const modelSlugValid =
    modelSlug.length <= WORKSPACE_GATEWAY_CUSTOM_MODEL_UPSTREAM_ID_MAX_LENGTH &&
    /^[!-{}-~]+$/.test(modelSlug);
  const modelSlugExists = customModels.some((model) => model.upstreamModelId === modelSlug);
  const modelSlugInvalid = modelSlug.length > 0 && (!modelSlugValid || modelSlugExists);
  const modelSlugHelp = modelSlugExists
    ? "That slug is already configured for this workspace."
    : modelSlug && !modelSlugValid
      ? "Use the exact printable slug with no spaces or |."
      : connected
        ? config.customModelConnectedHelp
        : config.customModelDisconnectedHelp;

  const refreshCustomModels = useCallback(async (): Promise<
    WorkspaceProviderCustomModel[] | null
  > => {
    if (!enabled) return null;
    await invalidateSharedQueries(client, customModelsKey);
    const result = peekSharedQuery<WorkspaceProviderCustomModel[]>(client, customModelsKey);
    return result?.error ? null : (result?.data ?? null);
  }, [client, customModelsKey, enabled]);

  // Mutation receipts update the provider's own rows, but catalogs, access
  // choices and organization summaries also depend on them. Invalidate these
  // even after navigation; the old page's callback no longer owns any UI.
  // Keep unrelated live provider usage and the authoritative saved rows intact.
  const invalidateDependentReads = useCallback(
    () =>
      Promise.all([
        invalidateSharedQueries(client, catalogKey),
        invalidateSharedQueries(client, [
          "model-settings",
          "access",
          "workspaces",
          props.workspaceId,
        ]),
        invalidateSharedQueries(client, ["model-settings", "workspace-snapshots"]),
      ]),
    [client, catalogKey, props.workspaceId],
  );

  const refreshConnection = useCallback(async (): Promise<ConnectionMetadata[] | null> => {
    if (!enabled || hasCatalogConnection) return null;
    if (props.canManageConnection) {
      await invalidateSharedQueries(client, connectionsKey);
      const result = peekSharedQuery<ConnectionMetadata[]>(client, connectionsKey);
      return result?.error ? null : (result?.data ?? null);
    }
    await invalidateSharedQueries(client, catalogKey);
    const result = peekSharedQuery(client, catalogKey);
    return result?.data && !result.error ? [] : null;
  }, [
    client,
    connectionsKey,
    catalogKey,
    props.canManageConnection,
    enabled,
    hasCatalogConnection,
  ]);

  const claudeUsage = useClaudeUsage({
    client,
    scope: "workspace",
    scopeId: props.workspaceId,
    enabled: enabled && !props.catalogConnection && config.provider === "claude_subscription",
    connected: Boolean(connected),
    credentialVersion: props.canManageConnection ? connection?.version : undefined,
    credentialId: props.canManageConnection ? connection?.id : undefined,
    canManage: props.canManageConnection,
    onCredentialChanged: refreshConnection,
  });

  useEffect(() => {
    if (modelBusy || !restoreModelInputFocusRef.current) return;
    restoreModelInputFocusRef.current = false;
    const activeElement = document.activeElement;
    if (
      activeElement === null ||
      activeElement === document.body ||
      (activeElement instanceof HTMLElement && addWorkflowRef.current?.contains(activeElement))
    ) {
      modelInputRef.current?.focus();
    }
  }, [modelBusy]);

  useEffect(() => {
    if (modelPendingRemoval !== null || !restoreRemovalFocusRef.current) return;
    restoreRemovalFocusRef.current = false;
    const target = removeFocusTargetRef.current;
    if (target?.isConnected) target.focus();
    else modelInputRef.current?.focus();
  }, [customModels, modelPendingRemoval]);

  /** Connects or replaces the key. Resolves true once it's saved; toasts on failure. */
  async function saveKey(apiKey: string): Promise<boolean> {
    const context = contextGeneration.current;
    const isCurrent = () => activeRef.current && context === contextGeneration.current;
    const token = apiKey.trim();
    if (!token || !enabled || props.catalogConnection || !props.canManageConnection || busy)
      return false;
    const value = token;
    const recordOutcome =
      config.id === "openrouter" || config.id === "opper" || config.id === "vercel-ai-gateway"
        ? trackModelConnection(
            config.id === "vercel-ai-gateway" ? "ai-gateway" : config.id,
            props.workspaceId,
          )
        : beginModelConnectJourney(config.id, "api_key");
    const operationId = crypto.randomUUID();
    const write = sharedQueryWriter(client);
    setBusy(true);
    const metadata = {
      credentialRole: config.credentialRole,
      credentialLabel: config.credentialLabel,
    };
    const saveConnection = async () =>
      connection && connection.status !== "revoked"
        ? await client.updateConnection(props.workspaceId, connection.id, {
            status: "active",
            credential: { apiKey: value },
            metadata,
            expectedVersion: connection.version,
            operationId,
          })
        : await client.createConnection(props.workspaceId, {
            providerDomain: config.providerDomain,
            kind: "api_key",
            subjectId: null,
            credential: { apiKey: value },
            grantedScopes: [],
            metadata,
            operationId,
          });
    const commitSavedConnection = (saved: ConnectionMetadata) => {
      recordOutcome("connected");
      const current = peekSharedQuery<ConnectionMetadata[]>(client, connectionsKey)?.data ?? [];
      write(connectionsKey, [
        saved,
        ...current.filter((item) => !isProviderConnection(item, config)),
      ]);
      void invalidateDependentReads();
      if (!isCurrent()) return;
      props.onConnectionChange?.();
      toast.success(`${config.credentialLabel} connected`);
    };
    try {
      const saved = await saveConnection();
      commitSavedConnection(saved);
      return isCurrent();
    } catch (caught) {
      if (!isCurrent()) {
        void invalidateSharedQueries(client, connectionsKey);
        void invalidateDependentReads();
        return false;
      }
      let finalError = caught;
      const outcomeUnknown =
        caught instanceof OpenGeniApiError ? caught.outcomeUnknown : caught instanceof Error;
      if (outcomeUnknown) {
        try {
          const replayed = await saveConnection();
          commitSavedConnection(replayed);
          return isCurrent();
        } catch (retryError) {
          finalError = retryError;
        }
      }
      void invalidateDependentReads();
      await refreshConnection();
      if (!isCurrent()) return false;
      recordOutcome("outcome_unknown");
      toast.error(`Couldn't save ${config.credentialLabel} key`, {
        description: userErrorText(finalError),
      });
      return false;
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }

  /** Resolves true once no active key remains; toasts either way. */
  async function disconnect(): Promise<boolean> {
    const context = contextGeneration.current;
    const isCurrent = () => activeRef.current && context === contextGeneration.current;
    if (!enabled || props.catalogConnection || !props.canManageConnection || busy) return false;
    if (!connection) return false;
    setBusy(true);
    try {
      await client.deleteConnection(props.workspaceId, connection.id);
      void invalidateDependentReads();
      const reconciled = await refreshConnection();
      if (!isCurrent()) return false;
      const committed =
        reconciled !== null &&
        !reconciled.some(
          (candidate) => isProviderConnection(candidate, config) && candidate.status === "active",
        );
      if (!committed) {
        toast.error(`Couldn't confirm ${config.credentialLabel} disconnect`, {
          description:
            reconciled === null
              ? "Reload the page before trying again."
              : `A newer ${config.credentialLabel} key is still connected.`,
        });
        return false;
      }
      props.onConnectionChange?.();
      toast.success(`${config.credentialLabel} disconnected`);
      return true;
    } catch (caught) {
      void invalidateDependentReads();
      const reconciled = await refreshConnection();
      if (!isCurrent()) return false;
      const committed =
        reconciled !== null &&
        !reconciled.some(
          (candidate) => isProviderConnection(candidate, config) && candidate.status === "active",
        );
      if (committed) {
        props.onConnectionChange?.();
        toast.success(`${config.credentialLabel} disconnected`);
        return true;
      }
      toast.error(`Couldn't disconnect ${config.credentialLabel}`, {
        description: userErrorText(caught),
      });
      return false;
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }

  async function addCustomModel(upstreamModelId?: string) {
    const context = contextGeneration.current;
    const isCurrent = () => activeRef.current && context === contextGeneration.current;
    if (!enabled || !props.canManageCustomModels || modelBusy) return;
    const submittedSlug = upstreamModelId ?? modelSlug;
    if (
      !submittedSlug ||
      submittedSlug.length > WORKSPACE_GATEWAY_CUSTOM_MODEL_UPSTREAM_ID_MAX_LENGTH ||
      !/^[!-{}-~]+$/.test(submittedSlug) ||
      customModels.some((model) => model.upstreamModelId === submittedSlug)
    )
      return;
    const pending = pendingModelCreateRef.current;
    const operationId =
      pending?.upstreamModelId === submittedSlug ? pending.operationId : crypto.randomUUID();
    pendingModelCreateRef.current = {
      upstreamModelId: submittedSlug,
      operationId,
    };
    const write = sharedQueryWriter(client);
    restoreModelInputFocusRef.current = true;
    setModelBusy(true);
    const confirmAdded = (saved: WorkspaceProviderCustomModel) => {
      const current =
        peekSharedQuery<WorkspaceProviderCustomModel[]>(client, customModelsKey)?.data ?? [];
      write(customModelsKey, [
        ...current.filter(
          (candidate) =>
            candidate.id !== saved.id && candidate.upstreamModelId !== saved.upstreamModelId,
        ),
        saved,
      ]);
      void invalidateDependentReads();
      if (!isCurrent()) return;
      pendingModelCreateRef.current = null;
      setModelSlug((draft) => (draft === submittedSlug ? "" : draft));
      props.onConnectionChange?.();
      toast.success(`${config.modelToastName} added`, {
        description: connected
          ? "It can now appear in this workspace's model picker."
          : `It can be picked once ${config.credentialLabel} is connected.`,
      });
    };
    try {
      const create = () =>
        config.createCustomModel(client, props.workspaceId, {
          operationId,
          upstreamModelId: submittedSlug,
          ...((config.provider === "anthropic" || config.provider === "claude_subscription") &&
          claudeModelLabel(submittedSlug) !== submittedSlug
            ? { label: claudeModelLabel(submittedSlug) }
            : {}),
        });
      let saved: WorkspaceProviderCustomModel;
      try {
        saved = await create();
      } catch {
        saved = await create();
      }
      confirmAdded(saved);
    } catch (caught) {
      void invalidateDependentReads();
      const reconciled = await refreshCustomModels();
      if (!isCurrent()) return;
      const committed = reconciled?.find(
        (candidate) => candidate.upstreamModelId === submittedSlug,
      );
      if (committed) {
        confirmAdded(committed);
        return;
      }
      toast.error(`Couldn't confirm ${config.modelToastName} add`, {
        description: userErrorText(caught),
      });
    } finally {
      if (isCurrent()) setModelBusy(false);
    }
  }

  async function removeCustomModel(model: WorkspaceProviderCustomModel): Promise<boolean> {
    const context = contextGeneration.current;
    const isCurrent = () => activeRef.current && context === contextGeneration.current;
    if (!enabled || !props.canManageCustomModels) return false;
    const modelIndex = customModels.findIndex((candidate) => candidate.id === model.id);
    const focusModelId =
      customModels[modelIndex + 1]?.id ?? customModels[modelIndex - 1]?.id ?? null;
    setRemovingModelId(model.id);
    const operationId =
      pendingModelDeleteOperationsRef.current.get(model.id) ?? crypto.randomUUID();
    pendingModelDeleteOperationsRef.current.set(model.id, operationId);
    const write = sharedQueryWriter(client);
    const confirmRemoved = () => {
      const current =
        peekSharedQuery<WorkspaceProviderCustomModel[]>(client, customModelsKey)?.data ?? [];
      write(
        customModelsKey,
        current.filter((candidate) => candidate.id !== model.id),
      );
      void invalidateDependentReads();
      if (!isCurrent()) return;
      pendingModelDeleteOperationsRef.current.delete(model.id);
      removeFocusTargetRef.current = focusModelId
        ? (removeButtonRefs.current.get(focusModelId) ?? modelInputRef.current)
        : modelInputRef.current;
      props.onConnectionChange?.();
      toast.success(`${config.modelToastName} removed`);
    };
    try {
      const remove = () =>
        config.deleteCustomModel(client, props.workspaceId, model.id, {
          expectedVersion: model.version,
          operationId,
        });
      try {
        await remove();
      } catch {
        await remove();
      }
      confirmRemoved();
      return true;
    } catch (caught) {
      void invalidateDependentReads();
      const reconciled = await refreshCustomModels();
      if (!isCurrent()) return false;
      if (reconciled !== null) {
        const originalStillPresent = reconciled.some((candidate) => candidate.id === model.id);
        if (!originalStillPresent) {
          const replacement = reconciled.find(
            (candidate) => candidate.upstreamModelId === model.upstreamModelId,
          );
          if (!replacement) {
            confirmRemoved();
            return true;
          }
          pendingModelDeleteOperationsRef.current.delete(model.id);
          setModelPendingRemoval(replacement);
        }
      }
      toast.error(`Couldn't confirm ${config.modelToastName} removal`, {
        description: userErrorText(caught),
      });
      return false;
    } finally {
      if (isCurrent()) setRemovingModelId(null);
    }
  }

  const connectionLoaded = props.catalogConnection?.loaded ?? loaded;
  const connectionError = props.catalogConnection?.error ?? error;
  const settled = connectionLoaded && customModelsLoaded;
  // Hide an empty provider only when the caller can manage neither the
  // credential nor custom models. Read-only members still see an existing
  // connection or catalog, and either authority can reach its own controls.
  const hidden =
    !props.canManageConnection &&
    !props.canManageCustomModels &&
    (!settled || (!error && !customModelsError && !connected && customModels.length === 0));

  return {
    config,
    scopeLabel: "Workspace",
    organization: false,
    accessTarget: {
      client,
      workspaceId: props.workspaceId,
      kind: config.provider === "vercel" ? "vercel_gateway" : config.provider,
      connectionId: "current",
    },
    canManageConnection: enabled && !props.catalogConnection && props.canManageConnection,
    canManageCustomModels: enabled && props.canManageCustomModels,
    canManageAccess: enabled && (props.canManageAccess ?? props.canManageCustomModels),
    connection,
    connected,
    loaded: connectionLoaded,
    customModelsLoaded,
    claudeUsage: config.provider === "claude_subscription" ? claudeUsage : undefined,
    settled: !enabled || settled,
    hidden: !enabled || Boolean(props.catalogConnection) || hidden,
    error: connectionError,
    customModelsError,
    customModels,
    busy,
    modelSlug,
    setModelSlug,
    modelBusy,
    modelSlugValid,
    modelSlugExists,
    modelSlugInvalid,
    modelSlugHelp,
    removingModelId,
    modelPendingRemoval,
    modelInputRef,
    addWorkflowRef,
    removeButtonRefs,
    removeFocusTargetRef,
    restoreRemovalFocusRef,
    refreshConnection,
    refreshCustomModels,
    saveKey,
    disconnect,
    addCustomModel,
    removeCustomModel: (model) =>
      removeCustomModel(
        customModels.find((candidate) => candidate.id === model.id) ??
          (model as WorkspaceProviderCustomModel),
      ),
    setModelPendingRemoval: (model) =>
      setModelPendingRemoval(model as WorkspaceProviderCustomModel | null),
  };
}

/** Status of the provider, in words, for the row and the page header. */
export function providerStatus(state: ProviderConnection): {
  status: "connected" | "not_connected" | "unavailable" | "loading";
  label: string;
} {
  if (!state.settled) return { status: "loading", label: "Loading…" };
  if (state.claudeUsage?.value?.refreshStatus === "reconnect")
    return { status: "unavailable", label: "Replace token" };
  if (state.error || state.customModelsError)
    return { status: "unavailable", label: "Unavailable" };
  return state.connected
    ? { status: "connected", label: "Connected" }
    : { status: "not_connected", label: "Not connected" };
}

/* ----------------------------------------------------------------------------
   The list row.
   -------------------------------------------------------------------------- */

/**
 * Whether the provider has a row in the Accounts list: a connected key, custom
 * models waiting for one, or a read failure worth showing. Unconnected
 * providers are choices on the Connect account page, not rows.
 */
export function providerListed(state: ProviderConnection): boolean {
  if (state.hidden) return false;
  const status = providerStatus(state).status;
  return (
    status === "loading" ||
    status === "connected" ||
    status === "unavailable" ||
    state.customModels.length > 0
  );
}

export function ProviderConnectionRow({
  state,
  onOpen,
  scope,
  setAside,
}: {
  state: ProviderConnection;
  /** Opens the provider's page; omitted for a read-only row. */
  onOpen?: (() => void) | undefined;
  /** Who the key is for: "Everyone in Acme", "This workspace only". */
  scope?: ReactNode;
  /** Why new work here doesn't use this key; the row then reads "Not in use". */
  setAside?: string | null | undefined;
}) {
  const { config } = state;
  const status = providerStatus(state);
  const models = state.customModels.length;
  const modelsLabel =
    models === 0 ? "Choose models" : models === 1 ? "1 model" : `${models} models`;
  if (status.status === "loading") return <ListRowSkeleton count={1} />;
  return (
    <ListRow
      leading={<ProviderTile provider={config.mark ?? config.provider} size="lg" />}
      title={config.title}
      meta={[
        scope,
        status.status === "connected"
          ? config.provider === "claude_subscription"
            ? "Claude plan"
            : "API key"
          : status.label,
        setAside ?? modelsLabel,
      ]}
      cells={
        setAside
          ? { usage: NOT_IN_USE }
          : state.claudeUsage && state.connected
            ? { usage: <ClaudeUsageReadout state={state.claudeUsage} /> }
            : {}
      }
      {...(onOpen
        ? {
            onOpen,
            indicator:
              status.status === "unavailable"
                ? {
                    kind: "unavailable" as const,
                    label: status.label === "Replace token" ? "Replace token" : "Couldn't load",
                  }
                : ("open" as const),
          }
        : {})}
    />
  );
}

/* ----------------------------------------------------------------------------
   The provider's page.
   -------------------------------------------------------------------------- */

export type ReadOnlyProviderCatalog = {
  models: readonly { id: string; label: string }[];
  loading: boolean;
  error: string | null;
};
function ProviderCatalogModels({
  state,
  catalog,
}: {
  state: ProviderConnection;
  catalog: ReadOnlyProviderCatalog;
}) {
  return (
    <DetailSection
      title={state.config.customModelsHeading}
      description="Models made available by the organization. Ask an owner or admin to change them."
    >
      {catalog.loading ? (
        <p className="text-sm text-fg-muted">Loading models…</p>
      ) : catalog.error ? (
        <p role="alert" className="text-sm text-danger">
          Couldn’t load models.
        </p>
      ) : catalog.models.length ? (
        <SettingRowGroup>
          {catalog.models.map((model) => (
            <SettingRow
              key={model.id}
              label={model.label}
              description="Uses the connected Claude subscription"
            />
          ))}
        </SettingRowGroup>
      ) : (
        <p className="text-sm text-fg-muted">No models available here.</p>
      )}
    </DetailSection>
  );
}
export function ProviderCustomModels({
  state,
  readOnlyCatalog,
}: {
  state: ProviderConnection;
  readOnlyCatalog?: ReadOnlyProviderCatalog | undefined;
}) {
  const { config } = state;
  const modelSlugHelpId = useId();
  if (readOnlyCatalog) return <ProviderCatalogModels state={state} catalog={readOnlyCatalog} />;
  const isClaude = config.provider === "anthropic" || config.provider === "claude_subscription";
  const noun = config.customModelNoun ?? "model";
  // Some providers check each model against the connected key, so it comes first.
  const addAfterConnect =
    config.customModelsAfterConnect && !state.connected ? config.customModelsAfterConnect : null;
  const readiness = state.error
    ? config.unavailableModelDescription
    : state.connected
      ? config.readyModelDescription
      : config.waitingModelDescription;
  return (
    <DetailSection title={config.customModelsHeading} description={config.customModelsDescription}>
      <div className="flex min-w-0 flex-col gap-4">
        {isClaude && state.canManageCustomModels ? (
          <SettingRowGroup>
            {CLAUDE_MODEL_CHOICES.filter(
              (model) =>
                !state.customModels.some((current) => current.upstreamModelId === model.id),
            ).map((model) => (
              <SettingRow
                key={model.id}
                label={model.label}
                description="Available if included in your account"
                control={
                  <RowButton
                    disabled={state.modelBusy || !state.customModelsLoaded}
                    onClick={() => void state.addCustomModel(model.id)}
                  >
                    <PlusIcon aria-hidden="true" />
                    Add
                  </RowButton>
                }
              />
            ))}
          </SettingRowGroup>
        ) : null}
        {state.canManageCustomModels && addAfterConnect ? (
          <p className="text-sm text-fg-muted">{addAfterConnect}</p>
        ) : state.canManageCustomModels ? (
          <Disclosure
            title={
              isClaude
                ? "Add another Claude model"
                : noun === "model"
                  ? "Add a custom model"
                  : `Add a ${noun}`
            }
            defaultOpen={!isClaude}
          >
            <div ref={state.addWorkflowRef} className="flex min-w-0 flex-col gap-1.5">
              {state.modelKind ? (
                <SegmentedControl
                  size="sm"
                  aria-label={`What the ${noun} serves`}
                  options={[
                    { value: "chat", label: "Chat" },
                    { value: "embedding", label: "Embeddings" },
                  ]}
                  value={state.modelKind.value}
                  onValueChange={state.modelKind.set}
                  disabled={state.modelBusy}
                  className="mb-1 self-start"
                />
              ) : null}
              <div className="flex min-w-0 gap-2">
                <TextInput
                  ref={state.modelInputRef}
                  mono
                  value={state.modelSlug}
                  onChange={(event) => state.setModelSlug(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !state.modelBusy) {
                      event.preventDefault();
                      void state.addCustomModel();
                    }
                  }}
                  disabled={state.modelBusy}
                  className="min-w-0 flex-1"
                  placeholder={state.modelSlugPlaceholder ?? config.customModelPlaceholder}
                  aria-label={config.customModelInputAriaLabel}
                  aria-describedby={modelSlugHelpId}
                  aria-invalid={state.modelSlugInvalid || undefined}
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                />
                <Button
                  type="button"
                  variant="outline"
                  disabled={state.modelBusy || !state.modelSlugValid || state.modelSlugExists}
                  onClick={() => void state.addCustomModel()}
                  className="h-9 rounded-[10px] pointer-coarse:h-11"
                >
                  {state.modelBusy ? (
                    <Loader2Icon aria-hidden="true" className="motion-safe:animate-spin" />
                  ) : (
                    <PlusIcon aria-hidden="true" />
                  )}
                  {`Add ${noun}`}
                </Button>
              </div>
              <p
                id={modelSlugHelpId}
                className={
                  state.modelSlugInvalid
                    ? "text-xs leading-4.5 text-danger"
                    : "text-xs leading-4.5 text-fg-muted"
                }
                aria-live="polite"
                aria-atomic="true"
              >
                {state.modelSlugHelp}
              </p>
            </div>
          </Disclosure>
        ) : null}

        {state.customModelsError ? (
          <ErrorMessage
            title="Couldn't load custom models."
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={state.modelBusy}
                onClick={() => void state.refreshCustomModels()}
                className="rounded-[10px] pointer-coarse:h-11"
              >
                Try again
              </Button>
            }
            {...apiErrorDetails(state.customModelsError)}
          >
            {apiErrorAdvice(state.customModelsError)}
          </ErrorMessage>
        ) : null}

        {state.customModelsLoaded &&
        !state.customModelsError &&
        state.customModels.length === 0 &&
        !(state.canManageCustomModels && addAfterConnect) ? (
          <p className="text-sm text-fg-muted">{config.emptyCustomModelsDescription}</p>
        ) : null}

        {state.customModelsLoaded && !state.customModelsError && state.customModels.length > 0 ? (
          <SettingRowGroup
            role="list"
            aria-label={`${config.customModelNoun ? config.customModelsHeading : "Custom models"} on ${config.title}`}
            className="-mb-3"
          >
            {state.customModels.map((model) => (
              <SettingRow
                key={model.id}
                role="listitem"
                label={
                  <span>
                    {model.label ??
                      (isClaude ? claudeModelLabel(model.upstreamModelId) : model.upstreamModelId)}
                  </span>
                }
                description={
                  state.customModelDetail ? (
                    <>
                      <span className="block">{readiness}</span>
                      <span className="block">{state.customModelDetail(model)}</span>
                    </>
                  ) : (
                    readiness
                  )
                }
                control={
                  state.canManageCustomModels ? (
                    <span className="flex items-center gap-1">
                      {state.customModelAction?.(model)}
                      <Button
                        ref={(node) => {
                          if (node) state.removeButtonRefs.current.set(model.id, node);
                          else state.removeButtonRefs.current.delete(model.id);
                        }}
                        type="button"
                        size="icon-sm"
                        variant="ghost"
                        className="-mr-1.5 rounded-[10px] text-fg-subtle hover:text-danger pointer-coarse:size-11"
                        disabled={state.removingModelId !== null}
                        aria-label={`Remove ${model.upstreamModelId}`}
                        onClick={() => {
                          state.removeFocusTargetRef.current =
                            state.removeButtonRefs.current.get(model.id) ??
                            state.modelInputRef.current;
                          state.restoreRemovalFocusRef.current = true;
                          state.setModelPendingRemoval(model);
                        }}
                      >
                        {state.removingModelId === model.id ? (
                          <Loader2Icon aria-hidden="true" className="motion-safe:animate-spin" />
                        ) : (
                          <MinusCircleIcon aria-hidden="true" />
                        )}
                      </Button>
                    </span>
                  ) : null
                }
              />
            ))}
          </SettingRowGroup>
        ) : null}
      </div>
      <ConfirmDialog
        open={state.modelPendingRemoval !== null}
        onOpenChange={(next) => {
          if (!next) state.setModelPendingRemoval(null);
        }}
        title={
          state.modelPendingRemoval ? (
            <>
              Remove {config.modelToastName} “
              <span className="break-all">{state.modelPendingRemoval.upstreamModelId}</span>”?
            </>
          ) : (
            `Remove ${config.modelToastName}?`
          )
        }
        description="It disappears from new selections. Work already running and existing chats keep it."
        confirmLabel={`Remove ${noun}`}
        restoreFocusRef={state.removeFocusTargetRef}
        restoreFocusFallbackRef={state.modelInputRef}
        onConfirm={async () =>
          state.modelPendingRemoval
            ? await state.removeCustomModel(state.modelPendingRemoval)
            : false
        }
      />
    </DetailSection>
  );
}

/** The resource endpoint saved next to the key, for providers that need one. */
function ProviderEndpointInput({
  field,
  value,
  onChange,
  reading = null,
}: {
  field: ProviderEndpointField;
  value: string;
  onChange: (value: string) => void;
  /** The endpoint a pasted address amounts to, when it isn't the value itself. */
  reading?: string | null;
}) {
  // Judged once the person leaves the field, not while the URL is half typed.
  const [checked, setChecked] = useState(false);
  const problem = value.trim() ? field.validate(reading ?? value) : null;
  return (
    <Field
      label={field.label}
      hint={reading && !problem ? `Connects to ${reading}.` : field.hint}
      error={checked && problem ? problem : undefined}
      required
    >
      <TextInput
        mono
        type="url"
        inputMode="url"
        value={value}
        placeholder={field.placeholder}
        aria-label={field.ariaLabel}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
        onBlur={() => setChecked(true)}
      />
    </Field>
  );
}

export function ReplaceKeyDialog({
  state,
  open,
  onOpenChange,
}: {
  state: ProviderConnection;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { config } = state;
  const [endpoint, setEndpoint] = useState(state.endpoint ?? "");
  const credential = useCredentialDraft(state);
  const { reset } = credential;
  useEffect(() => {
    if (!open) {
      reset();
      setEndpoint(state.endpoint ?? "");
    }
  }, [open, state.endpoint, reset]);
  // A pasted Foundry or Cognitive Services address, or a Target URI, is read
  // as the resource's endpoint, as when connecting.
  const readEndpoint = config.endpointField?.read?.(endpoint)?.endpoint ?? null;
  const endpointToSave = readEndpoint ?? endpoint.trim();
  const endpointBlocked = Boolean(config.endpointField?.validate(endpointToSave));
  const choosing = credential.choices.length > 1;
  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      size="sm"
      leading={<ProviderTile provider={config.mark ?? config.provider} />}
      title={
        config.provider === "claude_subscription"
          ? "Replace Claude setup token"
          : choosing
            ? `Change how ${config.title} signs in`
            : state.hasKey === false
              ? `Add a key to ${config.title}`
              : `Replace the ${config.title} key`
      }
      description={
        state.hasKey === false
          ? "New work uses the key right away."
          : "New work uses the new credential right away. Work already running finishes on the old one."
      }
      submitLabel={
        config.provider === "claude_subscription"
          ? "Replace token"
          : choosing
            ? "Save sign-in"
            : state.hasKey === false
              ? "Add key"
              : "Replace key"
      }
      pendingLabel="Saving…"
      submitDisabled={!credential.ready || endpointBlocked}
      onSubmit={async () =>
        await state.saveKey(credential.key, {
          ...(config.endpointField ? { endpoint: endpointToSave } : {}),
          ...(credential.authentication ? { authentication: credential.authentication } : {}),
        })
      }
      onSubmitted={() => onOpenChange(false)}
    >
      <FieldStack>
        {config.endpointField ? (
          <ProviderEndpointInput
            field={config.endpointField}
            value={endpoint}
            onChange={setEndpoint}
            reading={
              readEndpoint && readEndpoint !== endpoint.trim().replace(/\/+$/, "")
                ? readEndpoint
                : null
            }
          />
        ) : null}
        <CredentialFields
          state={state}
          draft={credential}
          keyLabel={
            config.provider === "claude_subscription"
              ? "Setup token"
              : (config.credentialLabelText ?? "API key")
          }
          storedHint="It's stored encrypted and never shown again."
        />
      </FieldStack>
    </FormDialog>
  );
}

/* ----------------------------------------------------------------------------
   How a connection signs in. Most providers take one key; Azure OpenAI can
   instead sign in with Microsoft Entra ID, as the organization's own app
   (tenant, application and client secret) or as this deployment's identity
   when the operator offers it.
   -------------------------------------------------------------------------- */

const SIGN_IN_CHOICES: Record<
  OrganizationModelProviderAuthMethod,
  { title: string; description: string }
> = {
  api_key: {
    title: "API key",
    description: "A key from the resource’s Keys and Endpoint page.",
  },
  entra_client_secret: {
    title: "Microsoft Entra app",
    description:
      "An app registration and its client secret. Works when key access is turned off on the resource.",
  },
  entra_deployment_identity: {
    title: "This deployment's identity",
    description:
      "Signs in as the identity this deployment runs as. No secret to enter or rotate here.",
  },
};

const ENTRA_ROLE_HINT =
  "Give it the Cognitive Services OpenAI User role on the Azure OpenAI resource.";

type CredentialDraft = ReturnType<typeof useCredentialDraft>;

/** The credential being typed, and the sign-in it amounts to once complete. */
function useCredentialDraft(state: Pick<ProviderConnection, "signInMethods" | "authMethod">) {
  const choices = state.signInMethods ?? ["api_key"];
  const initial =
    state.authMethod && choices.includes(state.authMethod) ? state.authMethod : "api_key";
  const [method, setMethod] = useState<OrganizationModelProviderAuthMethod>(initial);
  const [key, setKey] = useState("");
  const [tenantId, setTenantId] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const reset = useCallback(() => {
    setMethod(initial);
    setKey("");
    setTenantId("");
    setClientId("");
    setClientSecret("");
  }, [initial]);
  const parsed =
    method === "entra_client_secret"
      ? OrganizationModelProviderEntraAuthentication.safeParse({
          method,
          tenantId: tenantId.trim(),
          clientId: clientId.trim(),
          clientSecret,
        })
      : method === "entra_deployment_identity"
        ? OrganizationModelProviderEntraAuthentication.safeParse({ method })
        : null;
  const authentication = parsed?.success ? parsed.data : undefined;
  return {
    choices,
    method: choices.includes(method) ? method : "api_key",
    setMethod,
    key: method === "api_key" ? key : "",
    setKey,
    tenantId,
    setTenantId,
    clientId,
    setClientId,
    clientSecret,
    setClientSecret,
    reset,
    authentication,
    ready: method === "api_key" ? Boolean(key.trim()) : authentication !== undefined,
  };
}

const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** A plain identifier field, judged once the person leaves it. */
function EntraIdInput({
  label,
  hint,
  value,
  placeholder,
  problem,
  onChange,
}: {
  label: string;
  hint: string;
  value: string;
  placeholder: string;
  problem: string | null;
  onChange: (value: string) => void;
}) {
  const [checked, setChecked] = useState(false);
  return (
    <Field
      label={label}
      hint={hint}
      error={checked && value.trim() && problem ? problem : undefined}
      required
    >
      <TextInput
        mono
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        onChange={(event) => onChange(event.target.value)}
        onBlur={() => setChecked(true)}
      />
    </Field>
  );
}

/** The sign-in choice (when there is one) and the fields of the chosen way. */
function CredentialFields({
  state,
  draft,
  keyLabel,
  storedHint,
}: {
  state: Pick<ProviderConnection, "config">;
  draft: CredentialDraft;
  keyLabel: string;
  storedHint: string;
}) {
  const { config } = state;
  return (
    <>
      {draft.choices.length > 1 ? (
        <Field
          label="How it signs in"
          group
          hint={
            draft.method === "entra_deployment_identity"
              ? "The deployment operator manages this identity. Ask them which identity it is, and give it the Cognitive Services OpenAI User role on the Azure OpenAI resource."
              : undefined
          }
        >
          <ChoiceCards
            value={draft.method}
            onValueChange={(value) => draft.setMethod(value as OrganizationModelProviderAuthMethod)}
            aria-label="How it signs in"
          >
            {draft.choices.map((choice) => (
              <ChoiceCard
                key={choice}
                value={choice}
                title={SIGN_IN_CHOICES[choice].title}
                description={SIGN_IN_CHOICES[choice].description}
              />
            ))}
          </ChoiceCards>
        </Field>
      ) : null}
      {draft.method === "api_key" ? (
        <Field label={keyLabel} hint={`${config.keyHelp} ${storedHint}`}>
          <SecretInput
            value={draft.key}
            autoComplete="off"
            aria-label={config.keyAriaLabel}
            onChange={(event) => draft.setKey(event.target.value)}
          />
        </Field>
      ) : draft.method === "entra_client_secret" ? (
        <>
          <EntraIdInput
            label="Directory (tenant) ID"
            hint="On the app registration’s Overview page in Microsoft Entra ID."
            placeholder="00000000-0000-0000-0000-000000000000"
            value={draft.tenantId}
            problem={
              GUID_PATTERN.test(draft.tenantId.trim()) ||
              /^[^\s/]+\.[^\s/]+$/u.test(draft.tenantId.trim())
                ? null
                : "Enter the directory (tenant) ID, or a domain such as contoso.onmicrosoft.com."
            }
            onChange={draft.setTenantId}
          />
          <EntraIdInput
            label="Application (client) ID"
            hint="On the same Overview page."
            placeholder="00000000-0000-0000-0000-000000000000"
            value={draft.clientId}
            problem={
              GUID_PATTERN.test(draft.clientId.trim())
                ? null
                : "Enter the application (client) ID, such as 00000000-0000-0000-0000-000000000000."
            }
            onChange={draft.setClientId}
          />
          <Field
            label="Client secret"
            hint={`The secret’s Value from Certificates & secrets. ${ENTRA_ROLE_HINT} ${storedHint}`}
          >
            <SecretInput
              value={draft.clientSecret}
              autoComplete="off"
              aria-label={`${config.title} client secret`}
              onChange={(event) => draft.setClientSecret(event.target.value)}
            />
          </Field>
        </>
      ) : null}
    </>
  );
}

export function ProviderDisconnectDialog({
  state,
  open,
  onOpenChange,
  onDisconnected,
}: {
  state: ProviderConnection;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDisconnected: () => void;
}) {
  const { config } = state;
  const models = state.customModels.length;
  return (
    <DestructiveConfirm
      open={open}
      onOpenChange={onOpenChange}
      title={`Disconnect ${config.title}?`}
      consequences={[
        models > 0
          ? `The ${models === 1 ? "model" : `${models} models`} using this connection stop working for new work.`
          : `Models billed to ${config.title} stop working for new work.`,
        "Work already running finishes first.",
        config.provider === "claude_subscription"
          ? "The saved token is removed from Opengeni. Your Claude subscription stays active."
          : state.authMethod === "entra_client_secret"
            ? "The saved client secret is removed from Opengeni. You can connect again at any time."
            : state.authMethod === "entra_deployment_identity"
              ? "Opengeni stops signing in as this deployment's identity here. You can connect again at any time."
              : "The saved API key is removed from Opengeni. You can reconnect with a valid key.",
      ]}
      confirmLabel="Disconnect"
      pendingLabel="Disconnecting…"
      onConfirm={async () => {
        const done = await state.disconnect();
        if (done) onDisconnected();
        return done;
      }}
    />
  );
}

/**
 * The provider's page: key, custom models, and (once limited) the models it
 * serves. `onBack` leaves the page; without it the page has no back link.
 */
export function ProviderConnectionPage({
  state,
  scopeName,
  onBack,
  onConnect,
  onEditAccess,
  footnote,
  keys,
}: {
  state: ProviderConnection;
  /** The workspace's or organization's name. */
  scopeName?: ReactNode;
  /** A last quiet section, such as where else a key can be connected. */
  footnote?: ReactNode;
  /** A section after the models, such as an organization's several Anthropic API keys. */
  keys?: ReactNode;
  onBack?: (() => void) | undefined;
  onConnect: () => void;
  onEditAccess?: (() => void) | undefined;
}) {
  const listLabel = useModelsListLabel();
  const { config } = state;
  const status = providerStatus(state);
  const signIn = state.connected ? state.authMethod : undefined;
  const changeSignIn = (state.signInMethods?.length ?? 0) > 1;
  const [replacing, setReplacing] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [removingKey, setRemovingKey] = useState(false);
  const access = useConnectionAccess({
    ...state.accessTarget,
    enabled: state.connected && Boolean(onEditAccess),
  });
  // "Models it can serve" shows only once this key is limited; Allowed models covers the rest.
  const showAccess =
    state.connected &&
    Boolean(onEditAccess) &&
    Boolean(
      access.error ||
      (access.data && (state.organization || access.data.policy.allowedModels !== null)),
    );
  const header = (
    <DetailPageHeader
      leading={<ProviderTile provider={config.mark ?? config.provider} />}
      title={config.title}
      chips={
        status.status === "loading" ? null : (
          <StatusBadge
            variant="outline"
            status={
              status.status === "connected"
                ? "connected"
                : status.status === "unavailable"
                  ? "unavailable"
                  : "off"
            }
          >
            {status.label}
          </StatusBadge>
        )
      }
      meta={[
        config.provider === "claude_subscription"
          ? "Claude plan"
          : signIn && signIn !== "api_key"
            ? SIGN_IN_CHOICES[signIn].title
            : state.hasKey === false
              ? "No API key"
              : "API key",
        scopeName ?? state.scopeLabel,
      ]}
      actions={
        state.canManageConnection ? (
          state.connected ? (
            <>
              <RowButton
                onClick={
                  config.provider === "claude_subscription" ? onConnect : () => setReplacing(true)
                }
                disabled={state.busy}
              >
                {config.provider === "claude_subscription"
                  ? "Sign in again"
                  : changeSignIn
                    ? "Change sign-in"
                    : state.hasKey === false
                      ? "Add key"
                      : "Replace key"}
              </RowButton>
              <MoreMenu label={`More actions for ${config.title}`}>
                {config.provider === "claude_subscription" ? (
                  <DropdownMenuItem onSelect={() => setReplacing(true)}>
                    Replace setup token
                  </DropdownMenuItem>
                ) : null}
                {state.removeKey && state.hasKey !== false ? (
                  <DropdownMenuItem onSelect={() => setRemovingKey(true)}>
                    Remove key
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem variant="destructive" onSelect={() => setDisconnecting(true)}>
                  <UnplugIcon />
                  Disconnect
                </DropdownMenuItem>
              </MoreMenu>
            </>
          ) : !state.error ? (
            <Button
              type="button"
              size="sm"
              onClick={onConnect}
              className="rounded-[10px] pointer-coarse:h-11"
            >
              Connect {config.title}
            </Button>
          ) : null
        ) : null
      }
    />
  );
  return (
    <DetailPage
      back={onBack ? { label: listLabel, onClick: onBack } : undefined}
      className={FLUSH_DETAIL_PAGE_CLASS}
    >
      {header}
      <DetailPageBody
        aside={
          <DetailAside label={`About ${config.title}`}>
            {signIn === "entra_client_secret" || signIn === "entra_deployment_identity" ? (
              <DetailAsideItem label="Signs in with" icon={<KeyRoundIcon />}>
                {signIn === "entra_client_secret"
                  ? "Microsoft Entra app, secret stored encrypted"
                  : "This deployment's identity"}
              </DetailAsideItem>
            ) : (
              <DetailAsideItem
                label={config.credentialLabelText ?? "API key"}
                icon={<KeyRoundIcon />}
              >
                {status.status === "loading"
                  ? "Loading…"
                  : status.status === "unavailable"
                    ? "Unavailable"
                    : state.connected
                      ? state.hasKey === false
                        ? "None"
                        : "Stored encrypted"
                      : "Not connected"}
              </DetailAsideItem>
            )}
            {(config.endpointField ?? config.endpointLabel) && state.connected && state.endpoint ? (
              <DetailAsideItem label={config.endpointField?.label ?? config.endpointLabel}>
                <span className="font-mono text-xs break-all">{state.endpoint}</span>
              </DetailAsideItem>
            ) : null}
            {/* Who it's for is in the header meta; the aside doesn't repeat it. */}
            <DetailAsideItem label="Billed to">{config.billedTo}</DetailAsideItem>
          </DetailAside>
        }
      >
        {state.error ? (
          <DetailSection>
            <ErrorMessage
              title={`Couldn't check ${config.title}.`}
              action={
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void state.refreshConnection()}
                  className="rounded-[10px] pointer-coarse:h-11"
                >
                  Try again
                </Button>
              }
              {...apiErrorDetails(state.error)}
            >
              {apiErrorAdvice(state.error)}
            </ErrorMessage>
          </DetailSection>
        ) : null}
        {!state.canManageConnection ? (
          <DetailSection>
            <p className="text-sm text-fg-muted">{config.connectionManagerDescription}</p>
          </DetailSection>
        ) : null}
        {state.claudeUsage && state.connected ? <ClaudeUsage state={state.claudeUsage} /> : null}
        <ProviderCustomModels state={state} />
        {keys ?? null}
        {showAccess && onEditAccess ? (
          <DetailSection title="Access">
            <SettingRowGroup className="-my-3">
              <ConnectionAccessRows
                access={access}
                organization={state.organization}
                canManage={state.canManageAccess}
                onEdit={onEditAccess}
              />
            </SettingRowGroup>
          </DetailSection>
        ) : null}
        {footnote ? <DetailSection>{footnote}</DetailSection> : null}
      </DetailPageBody>
      <ReplaceKeyDialog state={state} open={replacing} onOpenChange={setReplacing} />
      {state.removeKey ? (
        <ConfirmDialog
          open={removingKey}
          onOpenChange={setRemovingKey}
          title={`Remove the ${config.title} key?`}
          description="Opengeni stops sending a key to this endpoint. You can add one again at any time."
          confirmLabel="Remove key"
          pendingLabel="Removing…"
          onConfirm={async () => (await state.removeKey?.()) ?? false}
        />
      ) : null}
      <ProviderDisconnectDialog
        state={state}
        open={disconnecting}
        onOpenChange={setDisconnecting}
        onDisconnected={() => onBack?.()}
      />
    </DetailPage>
  );
}

/** The key step of Connect: one secret field, then the provider's page. */
/**
 * What a connect step needs from a provider's connection. The organization
 * hook, the workspace gateway hook and a workspace's own model keys
 * (useWorkspaceModelKeyConnect) all provide it, so a provider's connect step
 * is the same page wherever it is connected.
 */
export type ProviderConnectState = Pick<
  ProviderConnectionView,
  | "config"
  | "accessTarget"
  | "organization"
  | "connected"
  | "canManageConnection"
  | "saveKey"
  | "refreshConnection"
  | "signInMethods"
  | "authMethod"
  | "endpoint"
>;

export function ProviderConnectPage({
  state,
  onClose,
  onConnected,
  footerStart,
  fields,
  blockedReason,
  afterSave,
}: {
  state: ProviderConnectState;
  onClose: () => void;
  onConnected: () => void;
  footerStart?: ReactNode;
  /** Fields above the key, such as which workspaces can use it. */
  fields?: ReactNode;
  /** Why the key can't be saved yet (a choice above is incomplete). */
  blockedReason?: string | null;
  /** Runs once the key is saved, before its page opens (the form stays pending). */
  afterSave?: (() => Promise<void>) | undefined;
}) {
  const listLabel = useModelsListLabel();
  const { config } = state;
  const [endpoint, setEndpoint] = useState(state.endpoint ?? "");
  // A new connection names its first model here; replacing a key keeps its models.
  const modelField = state.connected ? undefined : config.firstModelField;
  const [model, setModel] = useState(modelField?.initialValue ?? "");
  // The model a pasted address named, kept in step with the address until edited.
  const modelFromEndpoint = useRef<string | null>(null);
  const [checked, setChecked] = useState({ model: false });
  const [error, setError] = useState<string | null>(null);
  const credential = useCredentialDraft(state);
  const endpointField = config.endpointField;
  const readEndpoint = endpointField?.read?.(endpoint) ?? null;
  const endpointToSave = readEndpoint?.endpoint ?? endpoint.trim();
  const endpointBlocked = Boolean(endpointField?.validate(endpointToSave));
  const modelProblem = modelField ? modelField.validate(model.trim()) : null;
  if (config.provider === "claude_subscription")
    return (
      <ClaudeSignInPage
        key={`${state.organization}:${state.accessTarget.organizationId ?? state.accessTarget.workspaceId}`}
        state={state}
        onClose={onClose}
        onConnected={onConnected}
        footerStart={footerStart}
        fields={fields}
        blockedReason={blockedReason}
        afterSave={afterSave}
      />
    );
  const checksFirst = Boolean(modelField);
  return (
    <ModelsFormPage
      connectStep
      backLabel={state.connected ? config.title : listLabel}
      headerAside={<ProviderTile provider={config.mark ?? config.provider} />}
      title={
        state.connected
          ? credential.choices.length > 1
            ? `Change how ${config.title} signs in`
            : `Replace ${config.title} API key`
          : `Connect ${config.title}`
      }
      description={(!state.connected && config.connectSummary) || config.summary}
      onClose={onClose}
      submitLabel={state.connected ? "Save replacement" : `Connect ${config.title}`}
      pendingLabel={checksFirst ? "Checking connection…" : "Connecting…"}
      submitAnalyticsAction={config.analyticsAction}
      submitDisabled={
        !credential.ready ||
        endpointBlocked ||
        Boolean(modelProblem) ||
        !state.canManageConnection ||
        Boolean(blockedReason)
      }
      disabledReason={
        state.canManageConnection
          ? (blockedReason ?? undefined)
          : "Only people who can manage connections can add a key."
      }
      footerStart={
        // A key checked before saving always says so, wherever it is connected.
        (footerStart === false && checksFirst ? undefined : footerStart) ??
        (checksFirst
          ? "We’ll check it with a short test message before saving."
          : state.organization
            ? "Shared with your organization’s workspaces. You can limit access on the account page."
            : undefined)
      }
      error={error}
      onSubmit={async () => {
        setError(null);
        const saved = await state.saveKey(credential.key, {
          ...(endpointField ? { endpoint: endpointToSave } : {}),
          ...(credential.authentication ? { authentication: credential.authentication } : {}),
          ...(modelField ? { models: [model.trim()] } : {}),
          reportError: setError,
        });
        if (saved) await afterSave?.();
        return saved;
      }}
      onSubmitted={onConnected}
    >
      <FieldStack>
        {fields}
        {endpointField ? (
          <ProviderEndpointInput
            field={endpointField}
            value={endpoint}
            onChange={(value) => {
              setEndpoint(value);
              setError(null);
              // A pasted Target URI names its deployment: fill it in, unless
              // the person already typed another one.
              const named = endpointField.read?.(value)?.model ?? null;
              if (named !== null || modelFromEndpoint.current !== null) {
                setModel((current) =>
                  current.trim() === "" || current === modelFromEndpoint.current
                    ? (named ?? "")
                    : current,
                );
              }
              modelFromEndpoint.current = named;
            }}
            reading={
              readEndpoint && readEndpoint.endpoint !== endpoint.trim().replace(/\/+$/, "")
                ? readEndpoint.endpoint
                : null
            }
          />
        ) : null}
        {modelField ? (
          <Field
            label={modelField.label}
            hint={modelField.hint}
            error={checked.model && model.trim() && modelProblem ? modelProblem : undefined}
            required
          >
            <TextInput
              mono
              aria-label={config.customModelInputAriaLabel}
              value={model}
              placeholder={modelField.placeholder}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              onChange={(event) => {
                setModel(event.target.value);
                setError(null);
              }}
              onBlur={() => setChecked({ model: true })}
            />
          </Field>
        ) : null}
        <CredentialFields
          state={state}
          draft={credential}
          keyLabel={config.credentialLabelText ?? "API key"}
          storedHint={
            checksFirst
              ? "It is stored encrypted and never shown again."
              : credential.method === "api_key"
                ? "It is stored encrypted. Connecting makes no model calls."
                : "It is stored encrypted. Connecting signs in once to check it and makes no model calls."
          }
        />
      </FieldStack>
    </ModelsFormPage>
  );
}

/** What "Models it can serve" edits for this provider. */
export function ProviderAccessPage({
  state,
  organizationName,
  onClose,
}: {
  state: ProviderConnection;
  organizationName?: string | undefined;
  onClose: () => void;
}) {
  const access = useConnectionAccess(state.accessTarget);
  return (
    <ConnectionAccessFormPage
      access={access}
      organization={state.organization}
      organizationName={organizationName}
      canManage={state.canManageAccess}
      name={state.config.title}
      onClose={onClose}
    />
  );
}

/* ----------------------------------------------------------------------------
   Standalone: the provider's page with its own data, for fixtures and places
   outside Settings > Models.
   -------------------------------------------------------------------------- */

export function AiGatewayConnectionCard(props: ProviderConnectionProps) {
  const client = useAppContext().client;
  return <AiGatewayConnectionCardWithClient key={props.workspaceId} {...props} client={client} />;
}

/** Isolated product fixture seam; production uses useProviderConnection on the Models page. */
export function AiGatewayConnectionCardWithClient(
  props: ProviderConnectionProps & { client: ChatClient<OpenGeniBrowserClient> },
) {
  return <StandaloneProviderConnection {...props} config={VERCEL_AI_GATEWAY_CONFIG} />;
}

export function OpenRouterConnectionCard(props: ProviderConnectionProps) {
  const client = useAppContext().client;
  return <OpenRouterConnectionCardWithClient key={props.workspaceId} {...props} client={client} />;
}

/** Isolated product fixture seam; production uses useProviderConnection on the Models page. */
export function OpenRouterConnectionCardWithClient(
  props: ProviderConnectionProps & { client: ChatClient<OpenGeniBrowserClient> },
) {
  return <StandaloneProviderConnection {...props} config={OPENROUTER_CONFIG} />;
}

export function OpperConnectionCard(props: ProviderConnectionProps) {
  const client = useAppContext().client;
  return <OpperConnectionCardWithClient key={props.workspaceId} {...props} client={client} />;
}

/** Isolated product fixture seam; production uses useProviderConnection on the Models page. */
export function OpperConnectionCardWithClient(
  props: ProviderConnectionProps & { client: ChatClient<OpenGeniBrowserClient> },
) {
  return <StandaloneProviderConnection {...props} config={OPPER_CONFIG} />;
}

function StandaloneProviderConnection(
  props: ProviderConnectionProps & {
    client: ChatClient<OpenGeniBrowserClient>;
    config: ProviderConnectionConfig;
  },
) {
  const state = useProviderConnection(props);
  const [connecting, setConnecting] = useState(false);
  if (state.hidden) return null;
  if (connecting) {
    return (
      <ProviderConnectPage
        state={state}
        onClose={() => setConnecting(false)}
        onConnected={() => setConnecting(false)}
      />
    );
  }
  return <ProviderConnectionPage state={state} onConnect={() => setConnecting(true)} />;
}

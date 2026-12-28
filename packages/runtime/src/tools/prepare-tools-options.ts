import type { MCPServer } from "@openai/agents";
import type {
  AttemptToolAuthorization,
  AttemptToolDefinition,
  AttemptToolEnvironment,
} from "@opengeni/codemode";
import type {
  AttemptToolCatalog,
  FirstPartyMcpToolName,
  McpAccountRouteLabel,
  Permission,
  SecretResolver,
  ToolAuthNeededPayload,
  ToolGatewayCaller,
  ToolGatewayCatalog,
  ToolGatewayCatalogEntry,
} from "@opengeni/contracts";
import type { NangoIntegrationDefinition } from "@opengeni/contracts/nango";
import type {
  ToolGateway,
  ToolGatewayApprovalResolver,
  ToolGatewayArgumentResolver,
  ToolGatewayAuthorization,
  ToolGatewayDefinition,
} from "@opengeni/tool-gateway";
import type {
  ConnectorAttachmentMaterializer,
  ConnectorFileMaterializationRequest,
} from "../connector-attachments";
import type { GmailRestMcpBridgeContext } from "../gmail-rest-mcp/types";
import type { InputWaitGuardResult, InputWaitRequest, InputWaitYield } from "../input-wait-yield";
import type { McpOperationPersistence } from "../mcp-operation-dispatch";
import type { RunMcpCredentials } from "../mcp-run-credentials";
import type { McpToolListCache } from "../mcp-tool-list-cache";
import type {
  FetchLike,
  ResolveConnectionCredentialInput,
  ResolveConnectionCredentialResult,
} from "../mcp/connection-credentials";
import type { McpToolListFailure } from "../mcp/tool-list-failure";
import type { ModelToolResultStore } from "../model-tool-result-store";
import type { NangoUsageRecorder } from "../nango-transport";
import type { SlackApiRateLimiter } from "../slack-rest-mcp";
import type { ToolOutputSecretRedaction } from "../tool-output-secret-redaction";
import type {
  AttemptConnectorActionBinding,
  ConnectorActionPolicyHooks,
} from "./connector-action-hooks";

export type PreparedAgentTools = {
  /** Shared by eager/deferred MCP, Codemode, and this attempt's Agent. */
  inputWaitYield?: InputWaitYield;
  mcpServers: MCPServer[];
  /** Protocol-neutral catalog for current-human HTTP, MCP, and browser adapters. */
  toolGatewayCatalog: ToolGatewayCatalog | null;
  /** In-process authority behind every current-human gateway projection. */
  toolGateway: ToolGateway | null;
  /** One exact executable catalog shared by model MCP and Codemode projections. */
  attemptToolCatalog: AttemptToolCatalog | null;
  /** In-process authority behind the model MCP projection of the same catalog. */
  attemptToolEnvironment: AttemptToolEnvironment | null;
  /** Attempt-frozen successful broker identity for each prepared MCP server. */
  resolvedMcpConnectionIds: ReadonlyMap<string, string>;
  close: () => Promise<void>;
  // Live, by-reference set of connector namespaces observed from codex_apps during
  // this preparation. The model-call builder reads it to keep the current turn's
  // tool_search description accurate. It is never persisted or used for inference
  // credential selection.
  codexConnectorNamespaces: Set<string>;
  /**
   * Live, by-reference: each best-effort MCP server whose connect or tools/list
   * failed during this preparation, with a short public reason. Progressive
   * discovery reports it in its own results, so an empty search is not
   * mistaken for "this integration has no such tool".
   */
  unavailableMcpServers: ReadonlyMap<string, string>;
  /**
   * Live, by-reference: the servers among `unavailableMcpServers` that could
   * not be reached at all (connection refused, DNS failure, timeout), so a
   * caller can say "try again" instead of "this tool doesn't exist".
   */
  unreachableMcpServers: ReadonlySet<string>;
  /**
   * Optional completion fence for non-eager MCP discovery. Only session-marked
   * eager servers are connected/listed before this handle is returned. Search,
   * deferred invocation, Codemode activation, and final cleanup may join this
   * promise; an ordinary first model response does not.
   */
  ready?: Promise<PreparedAgentTools>;
  /** Start the same deferred preparation on first provider dispatch or earlier tool demand. */
  startDeferredPreparation?: () => void;
  /**
   * Only with `eagerToolListing: "host-joins"`: the eager servers' tool
   * lists, still in flight when this handle is returned. The host must await
   * it before it builds or runs the Agent; a required server's listing
   * failure rejects it with the same error the default mode throws.
   */
  eagerToolsListed?: Promise<void>;
};

/**
 * One already-compiled, in-process MCP server registered under the same stable
 * id used by Settings and ToolRef. Local adapters still pass through
 * PrefixedMcpServer, aggregate schema bounds, lazy disclosure, approval policy,
 * connector action policy, and lifecycle cleanup; only the remote MCP
 * transport construction is replaced.
 */
export type LocalMcpServerRegistration = {
  id: string;
  server: MCPServer;
  /**
   * Exact connection identity frozen while constructing the local adapter. It is
   * the approval identity only for a connector-backed (`connectionRef`) server;
   * a server without one is approved under its synthetic session-MCP identity.
   */
  resolvedConnectionId?: string;
  /** Metadata-only authority revision bound into current-human approvals. */
  approvalAuthority?: unknown;
  /** Stable operation semantics for cross-attempt continuation, evaluated per tool. */
  effectAuthority?: (toolName: string) => unknown;
  /** Provider-free argument/credential preflight for the current-human gateway. */
  preflightCall?: (
    toolName: string,
    args: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ) => Promise<void> | void;
};

export type ToolPreparationPhase =
  | "server_construction"
  | "required_connect"
  | "optional_connect"
  | "eager_tool_list"
  | "attempt_catalog_build"
  | "attempt_catalog_persist"
  | "workspace_gateway_catalog_build";

export type ToolPreparationPhaseMeasurement = {
  phase: ToolPreparationPhase;
  /** Background preparation starts immediately but is not a first-request dependency. */
  execution: "blocking" | "background";
  outcome: "completed" | "failed";
  durationSeconds: number;
};

export type PrepareToolsOptions = {
  /** Current-caller request lifetime; does not change attempt-owned lifetimes. */
  requestSignal?: AbortSignal;
  /**
   * The owner's cancellation of this preparation, such as a worker turn's
   * cancellation. It aborts nothing by itself: a server setup that ends after
   * it (or `requestSignal`) fired is recorded and logged as cancelled, not as
   * a server failure, because the turn that needed it is already gone.
   */
  cancellationSignal?: AbortSignal;
  /**
   * With deferred preparation, eager servers are connected before this
   * returns. "before-return" (default) also lists their tools first.
   * "host-joins" returns while the lists are in flight, on
   * `eagerToolsListed`, so the host can overlap its own pre-request work and
   * join before the Agent is built.
   */
  eagerToolListing?: "before-return" | "host-joins";
  /**
   * Connectors configured for this turn that the caller already left out, by
   * server id, with the plain reason. Tool discovery reports them beside the
   * connectors that fail to connect or list here, so a connector dropped
   * before preparation is never silently missing from search and listing.
   */
  preparationUnavailableMcpServers?: ReadonlyMap<string, string>;
  /**
   * Current-human workspace gateway only: give every connection-backed MCP
   * server (built-in bridges and remote servers) a side-effect-free approval
   * preflight, so an approval-required tool can be confirmed by a person. The
   * preflight resolves the exact connection without refreshing it or
   * recording provider use, and fails before an approval capability is issued
   * when the connection is missing, inactive, unbound or needs reconnection.
   */
  connectionApprovalPreflight?: boolean;
  /**
   * Attempt-scoped secret resolver. When present and enabled, remote MCP and
   * Codex-app tool arguments have their `{{secret:…}}` references resolved by
   * the gateway after approval; otherwise references pass through literally.
   */
  secretResolver?: SecretResolver | null;
  /** Current-caller live selected-target fence, before every physical MCP request. */
  authorizeProviderRequest?: () => Promise<void>;
  /**
   * Consulted before `wait_for_input` registers a wait. A returned message is
   * given to the model as a tool error instead of waiting, for example when the
   * wait would end a person's turn without any visible reply. It receives the
   * call's verbatim `reply` argument, if any.
   */
  inputWaitReplyGuard?: (request: InputWaitRequest) => Promise<InputWaitGuardResult>;
  /** Frozen, explicitly selected account labels keyed by execution route, not provider. */
  mcpAccountLabels?: ReadonlyMap<string, McpAccountRouteLabel>;
  /** Opt-in exact-attempt persistence; absence preserves ordinary MCP execution. */
  mcpOperationPersistence?: McpOperationPersistence;
  /** Live exact-owner control refresh; API remains read/observation authority. */
  refreshOwnedCommand?: (commandId: string) => Promise<boolean>;
  accountId?: string;
  workspaceId?: string;
  // Worker-asserted session scope for first-party MCP calls; enables
  // session-scoped tools such as goal management on the API side.
  sessionId?: string;
  // The calling turn's id, signed into the token so tools can classify the
  // caller from its own identity instead of the session's live active pointer.
  turnId?: string;
  // The exact executing attempt that owns the MCP call.
  attemptId?: string;
  executionGeneration?: number;
  subjectId?: string;
  subjectLabel?: string;
  /** Trusted immutable setup ceiling from the accepted execution policy. */
  credentialRestriction?: "developer_setup";
  // Immutable human authority used only for subject-owned connection lookup.
  // This is intentionally separate from the worker's first-party MCP identity.
  credentialSubjectId?: string;
  // The turn's frozen causal human. Informational, never authority.
  initiatingHumanSubjectId?: string | null;
  initiatingHumanExternalIdentity?: { source: string; externalId: string } | null;
  /**
   * The cross-turn tool list cache this preparation may use. Omitted, every
   * remote server lists live, as before; the worker's turn path passes its
   * process cache.
   */
  mcpToolListCache?: McpToolListCache;
  /** Each cross-turn tool list lookup a remote server made this turn. */
  onMcpToolListCacheLookup?: (outcome: "hit" | "miss") => void;
  /** Each server whose whole tool list was unavailable, once per preparation. */
  onMcpToolListFailure?: (failure: McpToolListFailure) => void;
  /** Trusted selected session-attached remote identities, never workspace defaults. */
  sessionAttachedRemoteMcpTargets?: readonly { id: string; url: string }[];
  /** Renewable, attempt-local headers; never copied into the MCP registry. */
  runMcpCredentials?: RunMcpCredentials;
  // Overrides the fixed first-party MCP permission set for this session's
  // delegated token (manager-style sessions). The caller is responsible for
  // having validated the set against the session creator's grant.
  firstPartyPermissions?: Permission[];
  // Exact model-visible catalog selection for the broad first-party server.
  // Permissions are signed separately and remain the authorization boundary.
  firstPartyTools?: FirstPartyMcpToolName[];
  // Trusted root-relative depth facts for model-visible catalog shaping. These
  // are signed into the delegated token as a pair; DB admission is unchanged.
  nestedAgentDepth?: number;
  effectiveMaxNestedAgentDepth?: number;
  resolveCredential?: (
    input: ResolveConnectionCredentialInput,
  ) => Promise<ResolveConnectionCredentialResult>;
  /** Shared Slack workspace/app method quota and provider Retry-After coordination. */
  slackRateLimit?: SlackApiRateLimiter;
  onAuthNeeded?: (payload: ToolAuthNeededPayload) => Promise<void> | void;
  /** Exact workspace-designated ChatGPT credential; unrelated to inference. */
  codexAppsAuth?: {
    clientVersion: string;
    withAuthorization: <T>(
      use: (token: { accessToken: string; chatgptAccountId: string | null }) => Promise<T>,
    ) => Promise<T>;
    /** Core admission commits before this one physical request; owns its response body. */
    withRequest?: (
      use: (token: { accessToken: string; chatgptAccountId: string | null }) => Promise<Response>,
      options?: { signal?: AbortSignal | null | undefined },
    ) => Promise<Response>;
  };
  /** Injectable final MCP transport for tests and embedded hosts. */
  mcpFetchImpl?: FetchLike;
  /** In-process protocol adapters keyed by their ordinary runtime registry id. */
  localMcpServers?: readonly LocalMcpServerRegistration[];
  /** Monotonic catalog generation for this execution attempt. */
  attemptToolCatalogGeneration?: number;
  /** Durable host seam; completion is required before the prepared catalog is demanded. */
  onAttemptToolCatalog?: (catalog: AttemptToolCatalog) => Promise<void> | void;
  /** Bounded critical-path timings; telemetry failures never affect preparation. */
  onPreparationPhase?: (measurement: ToolPreparationPhaseMeasurement) => void;
  /**
   * Already-authorized in-process tools (for example Browser/Computer
   * interaction operations). They are projected into the same model MCP list
   * and exact attempt catalog; this is not a second tool registry.
   */
  attemptToolDefinitions?: readonly AttemptToolDefinition[];
  /** Host authorization applied after catalog/input validation and before execution. */
  attemptToolAuthorize?: AttemptToolAuthorization;
  /** Live accepted-attempt fence, evaluated at execution rather than catalog
   * preparation. Includes model and Codemode calls and runs before consuming
   * connector approval authority. Does not alter catalog identity. */
  authorizeAttemptExecution?: () => Promise<void> | void;
  /** Attempt-bound connector policy installed into the canonical gateway lifecycle. */
  connectorActionPolicy?: ConnectorActionPolicyHooks;
  /** Private connector identities for exact-name attempt-local tools. */
  attemptConnectorActionBindings?: readonly AttemptConnectorActionBinding[];
  /** Build a current-human workspace gateway from the same prepared provider set. */
  workspaceToolGateway?: {
    generation?: number;
    createdAt?: Date;
    authorize?: ToolGatewayAuthorization;
    resolveApproval?: ToolGatewayApprovalResolver;
    /** Applied to every definition before `filterDefinition`. */
    mapDefinition?: (definition: ToolGatewayDefinition) => ToolGatewayDefinition;
    requireApproval?: (
      entry: ToolGatewayCatalogEntry,
      caller: ToolGatewayCaller,
      context: { transportMeta?: Record<string, unknown> | null },
    ) => boolean;
    /** Receives the `mapDefinition` result, so it sees the effective approval. */
    filterDefinition?: (definition: ToolGatewayDefinition) => boolean;
    /** Viewer-authority secret resolution for Site and workspace HTTP calls. */
    resolveArguments?: ToolGatewayArgumentResolver;
  };
  /**
   * Keeps the full text of a model-visible tool result larger than the
   * model's inline tool-output budget, so the model receives a view and reads
   * the rest with `tool_result_read`. Codemode callers receive exact results.
   */
  modelToolResultStore?: ModelToolResultStore;
  /**
   * Hides saved secret values the session resolved in every attempt tool's
   * result and errors, for model and Codemode callers alike, before the
   * result store sees them (tool-output-secret-redaction.ts).
   */
  toolOutputSecretRedaction?: ToolOutputSecretRedaction | null;
  /**
   * The current model's tool-output truncation policy in tokens, read for each
   * call so a mid-attempt model change is honoured. Local bridge projections
   * size their model-visible copy to it. Defaults to the settings value.
   */
  modelToolOutputTruncationTokens?: () => number;
  /**
   * Private exact-byte connector attachment bridge. Source URLs are passed only
   * through this host callback and never included in the returned MCP result.
   */
  materializeConnectorAttachments?: ConnectorAttachmentMaterializer;
  materializeGmailFile?: GmailRestMcpBridgeContext["materializeGmailFile"];
  /** Best-effort Nango usage accounting for proxy requests and tool calls. */
  recordNangoUsage?: NangoUsageRecorder;
  /** Operator definitions of the Nango-backed integrations, read once per turn. */
  nangoIntegrationDefinitions?: ReadonlyMap<string, NangoIntegrationDefinition>;
  readGmailFile?: GmailRestMcpBridgeContext["readGmailFile"];
  /** Private host callback that materializes exact bytes a reviewed connector downloaded. */
  materializeConnectorFile?: (request: ConnectorFileMaterializationRequest) => Promise<unknown>;
  /** Overlap every non-eager MCP connection/catalog with the first model request. */
  deferNonEagerUntilToolDemand?: boolean;
  /** When deferred preparation is enabled, keep its CPU/database work off the
   * pre-request path. The host calls startDeferredPreparation at provider
   * dispatch; real tool demand can start it earlier. Existing hosts start
   * immediately unless they explicitly own this lifecycle. */
  deferredPreparationStart?: "immediate" | "provider-dispatch";
  /** @internal Shared live cells used by deferred preparation handles. */
  deferredCodexConnectorNamespaces?: Set<string>;
  /** @internal Shared live cells used by deferred preparation handles. */
  deferredResolvedMcpConnectionIds?: Map<string, string>;
};

export type PrefixedMcpConnectorAttachmentAuthority = Readonly<{
  expectedProvider?: string;
  connectionIdForOperation: (operationId: string) => string | undefined;
  releaseOperation: (operationId: string) => void;
  authorizeAndMaterialize: (
    input: Parameters<ConnectorAttachmentMaterializer>[0],
  ) => ReturnType<ConnectorAttachmentMaterializer>;
}>;

export async function measureToolPreparationPhase<T>(
  options: PrepareToolsOptions,
  phase: ToolPreparationPhase,
  operation: () => Promise<T>,
  execution: ToolPreparationPhaseMeasurement["execution"] = "blocking",
): Promise<T> {
  const startedAt = performance.now();
  let outcome: ToolPreparationPhaseMeasurement["outcome"] = "completed";
  try {
    return await operation();
  } catch (error) {
    outcome = "failed";
    throw error;
  } finally {
    try {
      options.onPreparationPhase?.({
        phase,
        execution,
        outcome,
        durationSeconds: (performance.now() - startedAt) / 1_000,
      });
    } catch {
      // Diagnostics must not change MCP authority or lifecycle behavior.
    }
  }
}

import type { MCPServer } from "@openai/agents";
import { isLocalMcpBridgeServer, type LocalMcpBridgeMissingAccess } from "@opengeni/capabilities";
import type { AttemptToolEnvironment } from "@opengeni/codemode";
import type { Settings } from "@opengeni/config";
import {
  AttemptToolResult,
  type AttemptToolResult as AttemptToolResultValue,
  type McpAccountRouteLabel,
  mcpAccountRouteReviewLabel,
  type ToolAuthNeededPayload,
  type ToolDisplayMetadata,
  type ToolReviewContext,
  prefixedMcpToolName as sharedPrefixedMcpToolName,
} from "@opengeni/contracts";
import { appActionCurrentValueReadPlan } from "@opengeni/contracts/app-action-current-values";
import { APP_ACTION_CALL_TOOL_NAME } from "@opengeni/contracts/app-actions";
import {
  TOOL_REVIEW_READ_RESULT_MAX_BYTES,
  type ToolReviewCurrentValueRead,
  type ToolReviewReadPlan,
  toolReviewReadPlan,
} from "@opengeni/contracts/tool-review-current-values";
import { measureMcpPhase, recordToolCatalogLimit } from "@opengeni/observability";
import { ToolGatewayToolNotFoundError, sharedJson, sharedJsonFrom } from "@opengeni/tool-gateway";
import { isHarnessControlMcpToolName } from "../codex-tool-search";
import { executeCommandReadWithRefresh } from "../command-read-refresh";
import {
  ConnectorAttachmentTransferError,
  projectConnectorAttachmentTransfers,
} from "../connector-attachments";
import { estimateSerializedValueTokens } from "../compaction/token-estimates";
import {
  GOAL_COMPLETE_REPLY_NOT_DELIVERED,
  type InputWaitRequest,
  type InputWaitYield,
  waitForInputReply,
} from "../input-wait-yield";
import {
  type AccountParameterFill,
  type McpAccountChoice,
  type McpAccountParameter,
  McpAccountParameterChoiceError,
  accountChoicesFromResult,
  fillAccountParameters,
  isMcpAccountParameterChoiceError,
  withAccountParameterDefaults,
} from "../mcp-account-parameters";
import { McpToolCallObservation } from "../mcp-client";
import {
  MCP_INPUT_PENDING_RESULT,
  type McpInputExchange,
  type McpInputRequiredOption,
  isMcpInputRequiredResult,
  mcpInputRequiredOption,
  nextMcpInputRequiredStep,
} from "../mcp-input-requests";
import { uniqueListedMcpTools, withoutRedundantUuidPatterns } from "../mcp-listed-tools";
import {
  type McpToolReference,
  keepsServerPrefixedToolNames,
  mcpServerNamespace,
  mcpWireToolNames,
  prefixedMcpToolName,
} from "../mcp-model-tool-name";
import {
  MCP_MAX_TOOL_RESULT_BYTES,
  type McpAggregateToolListBudget,
  type McpToolListDrop,
  assertMcpPayloadWithinBytes,
  describeMcpToolListDrops,
  fitMcpToolListWithinBounds,
  isMcpPayloadTooLargeError,
  mcpDestinationRefusal,
} from "../mcp-network";
import {
  type McpOperationPersistence,
  hasActiveRecoverableMcpOperation,
} from "../mcp-operation-dispatch";
import { McpResultCustomDataBridge, unwrapSdkMcpResultProjection } from "../mcp-result-custom-data";
import { type RunMcpCredentials, isRunMcpCredentialError } from "../mcp-run-credentials";
import {
  type McpLifecycleOutcome,
  type McpServerOrigin,
  type McpToolCallGroupResult,
  type McpToolCallGroups,
  type McpToolCallOutcome,
  type McpToolFailureCause,
  mcpToolCallGroupResult,
  mcpToolMetricLabel,
} from "../metrics";
import { recordModelPreparationMeasurement } from "../model-preparation-diagnostics";
import { recordRuntimeMcpLifecycleMetric, recordRuntimeMcpToolCallMetric } from "../model-provider";
import {
  isRoutingMutationOutcomeUnknownError,
  isRoutingMutationOutputRejectedError,
} from "../sandbox";
import { withAccountLine } from "../tool-discovery-ranking";
import {
  type ToolReviewReadOptions,
  readToolReviewCurrentValues,
} from "../tool-review-current-values";
import { knownToolReviewCurrentValueRead } from "../tool-review-known-reads";
import type { ToolReviewConfirmer, ToolReviewReader } from "../tools/connector-action-hooks";
import type {
  LocalMcpServerRegistration,
  PrefixedMcpConnectorAttachmentAuthority,
} from "../tools/prepare-tools-options";
import { activeModelToolInvocation, modelMcpSourceCallId } from "../tools/tool-invocation";
import { admitGatewayModelArguments } from "./argument-admission";
import { MCP_AUTH_NEEDED_ERROR } from "./auth-needed";
import type { McpDestinationPolicyFailure } from "./connection-broker";
import type { RuntimeMcpTool } from "./connection-credentials";
import {
  MCP_SDK_LIFECYCLE_NAME,
  type McpLifecycleFailure,
  type McpLifecyclePhase,
  logPublicMcpLifecycleFailure,
  publicMcpLifecycleError,
} from "./lifecycle-errors";
import type { McpSentCredentials } from "./sent-credentials";
import {
  MCP_ACCOUNT_PARAMETER_LOOKUP_MS,
  MCP_ACCOUNT_PARAMETER_RETRY_MS,
  abortable,
  mcpErrorFields,
  mcpUnavailableReason,
  safeMcpServerIdentity,
} from "./setup-errors";
import {
  apiOperationFromMeta,
  currentValueReadFromMeta,
  displayTitleFromMeta,
  onlyReadsFromAnnotations,
} from "./tool-annotations";
import type { McpToolListCacheBinding } from "./tool-list-cache-binding";
import { type McpToolListFailure, mcpToolListFailureReason } from "./tool-list-failure";
import {
  MCP_TOOL_OUTCOME_UNCERTAIN_ERROR,
  boundedMcpToolResult,
  connectionAuthNeededError,
  hasMcpArgumentRejectionMark,
  isAuthNeededMcpError,
  isIntegrationInvocationOutcomeUnknownError,
  isToolOutcomeUncertainMcpError,
  mcpContentAsResult,
  mcpThrownFailureCause,
  mcpThrownToolCallOutcome,
  mcpToolOutcomeUncertainContent,
  mcpToolResultFailureCause,
  markMcpCallNotRun,
  mcpToolUnavailableContent,
  recoverableIntegrationFailure,
  stripFirstPartyArgumentRejection,
} from "./tool-outcomes";
import {
  exactMcpLifecycleError,
  isMcpConnectionLostError,
  isMcpServerUnreachableError,
  markCustomerMcpServerFailure,
  markRedactedCustomerMcpAccessRefusal,
  isRedactedCustomerMcpAccessRefusal,
  mcpTransportErrorWithRetryMetadata,
} from "./transport-errors";

type PreparedMcpOperationRecovery = {
  policy: NonNullable<Settings["mcpServers"][number]["operationRecovery"]>;
  persistence: McpOperationPersistence;
  destinationDigest: string;
  supported: boolean;
};

export const mcpOperationRecoveryByServer = new WeakMap<
  PrefixedMcpServer,
  PreparedMcpOperationRecovery
>();

export function configuredMcpOperationRecovery(server: PrefixedMcpServer, toolName: string) {
  const recovery = mcpOperationRecoveryByServer.get(server);
  return recovery && Object.hasOwn(recovery.policy, toolName) ? recovery : undefined;
}

/** @internal Exported for exact SDK-boundary conformance tests. */
export class PrefixedMcpServer implements MCPServer {
  readonly cacheToolsList: boolean;
  readonly customDataExtractor: NonNullable<MCPServer["customDataExtractor"]>;
  readonly toolMetaResolver: NonNullable<MCPServer["toolMetaResolver"]>;
  readonly name: string;
  readonly prefix: string;
  readonly registryId: string;
  /**
   * This server's namespace (mcpServerNamespace): the `server` in its tools'
   * `<server>__<tool>` wire names and Codemode paths. It depends only on the
   * server's identity.
   */
  readonly namespace: string;
  /** The namespace without its identity tag, one way to ask for its tools. */
  readonly namespaceBase: string;
  private readonly allowedTools: Set<string> | undefined;
  // Best-effort servers (optional refs, connectionRef-backed capability MCPs,
  // codex_apps) must never fail a turn: a tools/list throw degrades to zero
  // tools instead of propagating. Deduplicate the warn so one degraded server
  // doesn't spam the log when the SDK re-lists across model turns.
  private readonly bestEffort: boolean;
  private loggedListToolsFailure = false;
  /** Told once per attempt when this server's whole tool list is unavailable. */
  onToolListFailure: ((failure: McpToolListFailure) => void) | undefined;
  private reportedListFailure = false;
  /** Where this server records that some or all of its tools are unavailable this attempt. */
  unavailableSink: Map<string, string> | undefined;
  /** Where this server records that it could not be reached this attempt (see `unreachableMcpServers`). */
  unreachableSink: Set<string> | undefined;
  /**
   * True once the owner of this attempt's setup gave it up (prepareAgentTools'
   * cancellation or request signal). A connect that ends after that is
   * recorded as `cancelled` and not logged as a failure.
   */
  setupCancelled: (() => boolean) | undefined;
  /** Why setup was refused a credential, by server id (see connectionBrokerFetch). */
  setupAuthNeededReasons: ReadonlyMap<string, ToolAuthNeededPayload["reason"]> | undefined;
  /** Metric groups of this chat's calls to this server; set while preparing a chat's turn. */
  toolCallGroups: McpToolCallGroups | undefined;
  private toolFailureLogged = false;
  /** Set by this server's transport when a tools/list response is refused for size. */
  listSizeRefusal: { refused: boolean } | undefined;
  /** Set by this server's transport while its last MCP request was refused with 401 or 403. */
  accessRefusal: { status?: number } | undefined;
  /** What this server's requests carried, to take out of its results and errors. */
  sentCredentials: McpSentCredentials | undefined;
  destinationPolicyFailure: McpDestinationPolicyFailure | undefined;
  /**
   * Set for a remote server whose tools/list may come from the cross-turn
   * cache (see mcp-tool-list-cache.ts). Its transport records the credential
   * of each setup request in `recorder`.
   */
  toolListCache: McpToolListCacheBinding | undefined;
  /** The key this turn's list was served from, when it came from the cache. */
  private toolListCacheKey: string | null = null;
  private listedToolSchemaTokens = 0;
  private alwaysVisibleToolSchemaTokens = 0;
  private readonly eagerToolNames: ReadonlySet<string>;
  private readonly firstRequestModelNames = new Set<string>();
  private frozenTools: Promise<RuntimeMcpTool[]> | null = null;
  private rawToolList: Promise<readonly unknown[]> | null = null;
  private readonly originalToolNames = new Map<string, string>();
  private readonly displayMetadata = new Map<string, ToolDisplayMetadata>();
  /**
   * Person-facing titles from tool `_meta` for tools without an MCP title,
   * keyed by unprefixed name. Approval cards and activity rows read them;
   * the model never sees them.
   */
  private readonly displayTitles = new Map<string, string>();
  /** Unprefixed names of API integration operations; their cards read the request's fields. */
  private readonly apiOperations = new Set<string>();
  /**
   * Paired reads update tools declare in their `_meta`, keyed by unprefixed
   * name: approvals read the current values with them; the model never sees them.
   */
  private readonly currentValueReads = new Map<string, ToolReviewCurrentValueRead>();
  /**
   * Unprefixed names of the tools this server lists as only reading: a
   * paired read its `_meta` or the well-known connectors declare runs only
   * with one of them, never a tool that may change something.
   */
  private readonly readOnlyTools = new Set<string>();
  /** Unprefixed tool name -> the account parameters its calls may have filled in. */
  private readonly accountParameterTools = new Map<string, readonly McpAccountParameter[]>();
  /** One shared lookup of the account's values per parameter for this attempt. */
  private readonly accountChoiceLookups = new Map<
    string,
    { lookup: Promise<readonly McpAccountChoice[]>; retryAfter?: number }
  >();

  toolDisplayMetadata(name: string): ToolDisplayMetadata | undefined {
    return this.displayMetadata.get(name);
  }

  /** What a listed tool's reference names resolve by (mcpToolReferenceMatches). */
  toolReference(name: string): McpToolReference | undefined {
    const toolName = this.originalToolNames.get(name);
    return toolName === undefined
      ? undefined
      : {
          wireName: name,
          namespace: this.namespace,
          namespaceBase: this.namespaceBase,
          registryId: this.registryId,
          toolName,
        };
  }

  /** The connected account this server reaches, when it is an account route. */
  connectedAccountRoute(): McpAccountRouteLabel | undefined {
    return this.accountLabel;
  }
  /** Exact attempt-local classification, including names too long for a prefix. */
  modelToolNames(): Iterable<string> {
    return this.originalToolNames.keys();
  }
  /**
   * Model names of the listed tools that stay on the first request although
   * this server's other schemas are deferred: the harness control tools and
   * the session's exact eager tool list.
   */
  firstRequestModelToolNames(): ReadonlySet<string> {
    return this.firstRequestModelNames;
  }
  /**
   * Prepared best effort (optional, connection-backed or Codex Apps): its
   * tools may arrive after the first request, so none of them is listed there.
   */
  preparesBestEffort(): boolean {
    return this.bestEffort;
  }
  private attemptToolEnvironment: AttemptToolEnvironment | null = null;
  private attemptToolSubjectId = "worker:mcp-model";
  private readonly resultCustomDataBridge: McpResultCustomDataBridge;
  private readonly lifecycleFailures: Partial<Record<McpLifecyclePhase, McpLifecycleFailure>> = {};

  constructor(
    private readonly inner: MCPServer,
    registryId: string,
    allowedTools?: string[],
    bestEffort = false,
    private readonly aggregateToolBudget?: McpAggregateToolListBudget,
    private readonly aggregateSourceId = registryId,
    private readonly recoverySafeSetup = false,
    private readonly connectorAttachmentAuthority?: PrefixedMcpConnectorAttachmentAuthority,
    private modelToolSchemaAccountingDeferred = false,
    private readonly catalogCallPreflight?: NonNullable<
      LocalMcpServerRegistration["preflightCall"]
    >,
    private readonly approvalAuthority?: unknown,
    private readonly inputWaitYield?: InputWaitYield,
    private readonly refreshOwnedCommand?: (commandId: string) => Promise<boolean>,
    private readonly accountLabel?: McpAccountRouteLabel,
    private readonly runMcpCredentials?: RunMcpCredentials,
    private readonly effectAuthority?: LocalMcpServerRegistration["effectAuthority"],
    /**
     * Verified first-party Opengeni server (deployment URL + reserved id). Only
     * then may a catalog tool name become a metric label.
     */
    private readonly firstPartyCatalog = false,
    /**
     * Exact unprefixed names (ToolRef.eager list) that stay on the first model
     * request while this server's other schemas are deferred behind search.
     */
    eagerToolNames?: readonly string[],
    /**
     * Parameters the connected account fixes (mcp-account-parameters.ts).
     * Applied only by the wrapper around the physical server.
     */
    private readonly accountParameters: readonly McpAccountParameter[] = [],
    /**
     * Who runs this server (MCP_SERVER_ORIGINS): labels its metrics and marks
     * its setup failures. Attribution only; behavior never depends on it.
     */
    readonly serverOrigin: McpServerOrigin = "platform",
    /** Origin of tool calls already sent to the server (mcpToolCallOriginFor). */
    readonly toolCallOrigin: McpServerOrigin = serverOrigin,
  ) {
    this.eagerToolNames = new Set(eagerToolNames ?? []);
    this.registryId = registryId;
    // The SDK uses `name` for cache keys, traces, and lifecycle diagnostics.
    // Keep it unique per prepared registry server while never including URLs,
    // headers, provider bodies, or other credential-bearing data.
    this.name = `${MCP_SDK_LIFECYCLE_NAME}:${safeMcpServerIdentity(registryId)}`;
    this.prefix = prefixedMcpToolName(registryId, "");
    const own = mcpServerNamespace(registryId, accountLabel?.connector);
    this.namespace = own.namespace;
    this.namespaceBase = own.base;
    // This wrapper already freezes one exact tools/list promise per prepared
    // attempt. The Agents SDK process-global cache is keyed by this stable
    // registry name and therefore cannot represent attempt-scoped allowlists.
    // Keep the inner transport's own connection cache; repeated reads on this
    // wrapper still reuse frozenTools without another remote list request.
    this.cacheToolsList = false;
    this.resultCustomDataBridge = new McpResultCustomDataBridge({
      innerServer: inner,
      unprefixToolName: (toolName) => this.unprefixToolName(toolName),
      sdkModelOutput: "result",
    });
    this.customDataExtractor = this.resultCustomDataBridge.customDataExtractor;
    this.toolMetaResolver = this.resultCustomDataBridge.toolMetaResolver;
    this.allowedTools = allowedTools ? new Set(allowedTools) : undefined;
    this.bestEffort = bestEffort;
  }

  async connect(): Promise<void> {
    await this.connectWithLifecycleMetric(true);
  }

  /**
   * `ownerCancelled` is the wrapping server's cancellation, so a wrapped
   * server judges its connect by the setup that actually owns it.
   */
  private async connectWithLifecycleMetric(
    recordMetric: boolean,
    ownerCancelled?: () => boolean,
  ): Promise<void> {
    const startedAt = recordMetric ? performance.now() : 0;
    let outcome: McpLifecycleOutcome = "completed";
    const cancelled = ownerCancelled ?? (() => this.setupCancelled?.() === true);
    if (this.destinationPolicyFailure) {
      delete this.destinationPolicyFailure.reason;
      delete this.destinationPolicyFailure.report;
    }
    if (this.accessRefusal) delete this.accessRefusal.status;
    try {
      if (this.inner instanceof PrefixedMcpServer) {
        await this.inner.connectWithLifecycleMetric(false, cancelled);
      } else {
        await measureMcpPhase("client_setup", () => this.inner.connect());
      }
      delete this.lifecycleFailures.connect;
    } catch (caught) {
      const wasCancelled = cancelled();
      const error = (await this.sentCredentials?.redactError(caught, "sent")) ?? caught;
      outcome = mcpDestinationRefusal(this.destinationPolicyFailure?.reason)
        ? "refused_by_policy"
        : // The broker already refused this account a credential and told the
          // person it needs attention; the server itself was not the problem.
          this.setupAuthNeededReasons?.has(this.registryId)
          ? "auth_needed"
          : // Its owner gave the setup up first (the turn was cancelled), so
            // how it ended (an abort, a refusal of the no longer current
            // attempt) says nothing about the server. Judged when the connect
            // ends: a timeout before any cancellation stays a failure.
            wasCancelled
            ? "cancelled"
            : "failed";
      await this.reportDestinationPolicyFailure();
      // The SDK logs its rejected Error directly. Keep exact internal truth
      // out-of-band and reject only a structural public lifecycle error.
      const exactError = exactMcpLifecycleError(error, {
        recoverySafeSetup: this.recoverySafeSetup,
      });
      const publicError = publicMcpLifecycleError(exactError, "connect", this.registryId, {
        recoverySafeSetup: this.recoverySafeSetup,
      });
      this.markCustomerSetupFailure(error, exactError, publicError);
      this.lifecycleFailures.connect = {
        phase: "connect",
        publicError,
        exactError,
      };
      if (outcome === "cancelled") {
        console.info("[mcp] connect ended by cancellation", {
          serverId: this.registryId,
          serverOrigin: this.serverOrigin,
        });
      } else {
        logPublicMcpLifecycleFailure(publicError, this.serverOrigin);
      }
      // Callers still unwind through the same public lifecycle error.
      throw publicError;
    } finally {
      if (recordMetric) {
        recordRuntimeMcpLifecycleMetric(
          "connect",
          this.bestEffort ? "best_effort" : "strict",
          outcome,
          startedAt,
          this.serverOrigin,
        );
      }
    }
  }

  /** Marks what a failed setup throws, for wording and attribution only. */
  private markCustomerSetupFailure(original: unknown, ...surfaced: Error[]): void {
    if (this.serverOrigin !== "customer") return;
    markCustomerMcpServerFailure(...surfaced);
    const redactedBySdk = original instanceof Error && original.name === "MCPTransportError";
    if (
      (redactedBySdk && this.accessRefusal?.status !== undefined) ||
      isRedactedCustomerMcpAccessRefusal(original)
    )
      markRedactedCustomerMcpAccessRefusal(...surfaced);
  }

  async close(): Promise<void> {
    await this.closeWithLifecycleMetric(true);
  }

  private async reportDestinationPolicyFailure(): Promise<void> {
    const failure = this.destinationPolicyFailure;
    if (!failure?.report) return;
    const report = failure.report;
    delete failure.report;
    try {
      // The broker guards this write against an earlier refusal or a reconnect.
      await report();
    } catch {
      // A status-write failure must not replace the setup outcome.
    }
  }

  private async closeWithLifecycleMetric(recordMetric: boolean): Promise<void> {
    const startedAt = recordMetric ? performance.now() : 0;
    let outcome: "completed" | "failed" = "completed";
    this.releaseAggregateBudget();
    try {
      if (this.inner instanceof PrefixedMcpServer) {
        await this.inner.closeWithLifecycleMetric(false);
      } else {
        await this.inner.close();
      }
      delete this.lifecycleFailures.close;
    } catch (caught) {
      const error = (await this.sentCredentials?.redactError(caught, "sent")) ?? caught;
      outcome = "failed";
      const exactError = exactMcpLifecycleError(error);
      const publicError = publicMcpLifecycleError(exactError, "close", this.registryId);
      this.lifecycleFailures.close = {
        phase: "close",
        publicError,
        exactError,
      };
      logPublicMcpLifecycleFailure(publicError, this.serverOrigin);
      throw publicError;
    } finally {
      if (recordMetric) {
        recordRuntimeMcpLifecycleMetric(
          "close",
          this.bestEffort ? "best_effort" : "strict",
          outcome,
          startedAt,
          this.serverOrigin,
        );
      }
    }
  }

  unwrapLifecycleError(error: Error, phase: McpLifecyclePhase): Error | undefined {
    const failure = this.lifecycleFailures[phase];
    return failure?.publicError === error ? failure.exactError : undefined;
  }

  releaseAggregateBudget(): void {
    this.aggregateToolBudget?.remove(this.aggregateSourceId);
  }

  /** Fix the order in which these servers' tool lists are admitted to the shared budget. */
  static sequenceAggregateBudget(
    budget: McpAggregateToolListBudget,
    servers: readonly MCPServer[],
  ) {
    const prefixed = servers
      .filter((server): server is PrefixedMcpServer => server instanceof PrefixedMcpServer)
      .filter((server) => server.aggregateToolBudget === budget);
    // Opengeni's own server (harness control, goals) is admitted before any
    // connector, so a full budget never cuts its tools.
    budget.sequence(
      [
        ...prefixed.filter((server) => server.firstPartyCatalog),
        ...prefixed.filter((server) => !server.firstPartyCatalog),
      ].map((server) => ({
        sourceId: server.aggregateSourceId,
        start: () => server.freezeTools(),
      })),
    );
  }

  async listTools(): Promise<RuntimeMcpTool[]> {
    const startedAt = performance.now();
    let outcome: "completed" | "failed" = "completed";
    let count: number | undefined;
    try {
      this.frozenTools ??= this.loadAndFreezeTools();
      const tools = await this.frozenTools;
      count = tools.length;
      return tools;
    } catch (error) {
      outcome = "failed";
      throw error;
    } finally {
      recordModelPreparationMeasurement({
        phase: "mcp_tools_snapshot",
        outcome,
        durationSeconds: (performance.now() - startedAt) / 1_000,
        ...(count === undefined ? {} : { count }),
      });
    }
  }

  /**
   * Starts this server's network listing without admitting it. The catalog
   * build prefetches inside its bounded concurrency so a server waiting for
   * its admission turn never holds a listing slot.
   */
  prefetchTools(): Promise<void> {
    if (this.frozenTools) return Promise.resolve();
    return this.rawTools().then(
      () => undefined,
      () => undefined,
    );
  }

  private rawTools(): Promise<readonly unknown[]> {
    if (!this.rawToolList) {
      if (this.listSizeRefusal) this.listSizeRefusal.refused = false;
      const setup = this.destinationPolicyFailure;
      // A cached list was accepted under this turn's credential, which this
      // turn's own live setup just used: like a live list, it clears the
      // setup diagnostic that setup answer registered.
      const cached = this.cachedRawTools();
      if (cached) {
        const clear = setup?.clearSetupFailure;
        if (setup) delete setup.clearSetupFailure;
        this.rawToolList = (async () => {
          if (clear) {
            try {
              await clear();
            } catch {
              // A diagnostic write failure must not replace the tool list.
            }
          }
          return cached;
        })();
        return this.rawToolList;
      }
      if (setup) delete setup.clearSetupFailure;
      this.rawToolList = this.listRawToolsLive().then(
        async (tools) => {
          // Only a tool list the client accepted clears a saved setup diagnostic.
          const clear = setup?.clearSetupFailure;
          if (setup) delete setup.clearSetupFailure;
          if (clear) {
            try {
              await clear();
            } catch {
              // A diagnostic write failure must not replace the tool list.
            }
          }
          return tools;
        },
        (error: unknown) => {
          if (setup) delete setup.clearSetupFailure;
          throw error;
        },
      );
    }
    return this.rawToolList;
  }

  /**
   * This turn's list from the cross-turn cache, found by the credential this
   * turn's own setup used. A due entry is refreshed in the background over
   * this turn's connection; this turn keeps the list it was served.
   */
  private cachedRawTools(): readonly unknown[] | null {
    const binding = this.toolListCache;
    const setupCredential = binding?.recorder.setupCredentialDigest;
    if (!binding || !setupCredential) return null;
    const key = binding.key(setupCredential);
    if (!key) return null;
    const hit = binding.cache.get(key);
    if (!hit) {
      binding.onLookup?.("miss");
      return null;
    }
    this.toolListCacheKey = key;
    binding.onLookup?.("hit");
    if (hit.refreshDue && binding.cache.beginRefresh(key)) {
      void this.storeLiveToolList(binding).then(
        (stored) => {
          if (stored !== key) binding.cache.endRefresh(key);
        },
        () => binding.cache.endRefresh(key),
      );
    }
    return hit.tools;
  }

  private async listRawToolsLive(): Promise<unknown[]> {
    const binding = this.toolListCache;
    if (!binding) return await this.redactedTools(await this.inner.listTools());
    const { value } = await this.listAndStore(binding);
    return value;
  }

  /** List live and store the result under the credential every page used. */
  private async listAndStore(
    binding: McpToolListCacheBinding,
  ): Promise<{ value: unknown[]; key: string | null }> {
    const { value: listed, credentialDigest } = await binding.recorder.track(
      async () => await this.inner.listTools(),
    );
    // Before it is stored: a later turn may send a newer credential.
    const value = await this.redactedTools(listed);
    const key = credentialDigest ? binding.key(credentialDigest) : null;
    if (key) binding.cache.set(key, value);
    return { value, key };
  }

  private async redactedTools(tools: RuntimeMcpTool[]): Promise<unknown[]> {
    return (await this.sentCredentials?.redactTools(tools)) ?? tools;
  }

  private async storeLiveToolList(binding: McpToolListCacheBinding): Promise<string | null> {
    return (await this.listAndStore(binding)).key;
  }

  /**
   * A call to a tool from a cached list failed, either thrown or as an error
   * result (how standard SDK servers answer a removed tool): the server may no
   * longer list it, so the next turn lists live.
   */
  private evictCachedToolList(): void {
    if (this.toolListCacheKey === null) return;
    this.toolListCache?.cache.delete(this.toolListCacheKey);
    this.toolListCacheKey = null;
  }

  freezeTools(): Promise<RuntimeMcpTool[]> {
    return this.listTools();
  }

  bindAttemptToolEnvironment(environment: AttemptToolEnvironment, subjectId: string): void {
    if (this.attemptToolEnvironment && this.attemptToolEnvironment !== environment) {
      throw new Error(`MCP server ${this.registryId} is already bound to another attempt catalog`);
    }
    this.attemptToolEnvironment = environment;
    this.attemptToolSubjectId = subjectId;
  }

  /** Whether this server listed `toolName` to the model this turn. */
  ownsModelTool(toolName: string): boolean {
    return this.originalToolNames.has(toolName) && !this.omittedModelNames.has(toolName);
  }

  /**
   * The gateway check `callToolResult` runs, without calling the tool.
   * Without a bound attempt gateway the call does not check arguments here
   * either, so neither does this.
   */
  async admitModelArguments(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    if (!this.attemptToolEnvironment || !this.ownsModelTool(toolName)) return undefined;
    const unprefixed = this.unprefixToolName(toolName);
    if (!this.isAllowed(unprefixed)) return undefined;
    return admitGatewayModelArguments(this.attemptToolEnvironment, {
      modelName: toolName,
      expectedIdentity: { serverId: this.registryId, toolName: unprefixed },
      arguments: args,
    });
  }

  unprefixedToolName(toolName: string): string {
    return this.unprefixToolName(toolName);
  }

  /** True only for a verified first-party Opengeni server (deployment URL + reserved id). */
  isFirstPartyCatalog(): boolean {
    return this.firstPartyCatalog;
  }

  hasCatalogCallPreflight(): boolean {
    return this.catalogCallPreflight !== undefined;
  }

  catalogApprovalAuthority(): unknown {
    return this.approvalAuthority;
  }

  /** Whether what an approved call reaches is still what the person was shown. */
  async confirmReviewed(
    toolName: string,
    args: Record<string, unknown>,
    reviewed: ToolReviewContext,
  ): Promise<"unchanged" | "changed" | "unread"> {
    const bridge = this.inner as MCPServer & { confirmReviewed?: ToolReviewConfirmer };
    return typeof bridge.confirmReviewed === "function"
      ? await bridge.confirmReviewed(toolName, args, reviewed)
      : "unchanged";
  }

  async reviewContext(
    toolName: string,
    args: Record<string, unknown>,
    options?: ToolReviewReadOptions,
  ) {
    const bridge = this.inner as MCPServer & { reviewContext?: ToolReviewReader };
    // The paired read runs beside the bridge's own review facts, bounded.
    const [extra, current] = await Promise.all([
      typeof bridge.reviewContext === "function"
        ? bridge.reviewContext(toolName, args)
        : ({} as Partial<import("@opengeni/contracts").ToolReviewContext>),
      readToolReviewCurrentValues({
        updateTool: toolName,
        readsWithUpdateTool: this.firstPartyCatalog,
        plan: this.currentValueReadPlan(toolName, args),
        options,
        execute: async (readTool, readArgs, signal) =>
          await this.executeCatalogTool(readTool, readArgs, null, {
            signal,
            maxResultBytes: TOOL_REVIEW_READ_RESULT_MAX_BYTES,
          }),
      }),
    ]);
    const { subject, ...values } = current;
    // What it updates, by name, once the read found it.
    const connector = this.accountLabel?.connector;
    const named = subject ? (/\s/.test(subject) ? `“${subject}”` : subject) : undefined;
    const title = named
      ? connector
        ? `Update ${named} in ${connector}`
        : `Update ${named}`
      : this.displayTitles.get(toolName);
    return {
      ...(title ? { title } : {}),
      ...(this.apiOperations.has(toolName) ? { kind: "api" as const } : {}),
      // Values the bridge read itself win over a paired read.
      ...(extra.before ? {} : values),
      ...extra,
    };
  }

  /**
   * The read that shows an update's current values: for Opengeni's own app
   * actions their paired GET; for another server the read its bridge, its
   * tool's `_meta` or the well-known connectors declare. Undefined when
   * there is none, or the read isn't one of this server's tools.
   */
  private currentValueReadPlan(
    toolName: string,
    args: Record<string, unknown>,
  ): ToolReviewReadPlan | undefined {
    try {
      if (this.firstPartyCatalog) {
        return toolName === APP_ACTION_CALL_TOOL_NAME
          ? appActionCurrentValueReadPlan(args)
          : undefined;
      }
      const bridge = this.inner as MCPServer & {
        currentValueRead?: (toolName: string) => ToolReviewCurrentValueRead | undefined;
      };
      // An in-process bridge's own declaration is trusted code; one from a
      // tool's `_meta` or the well-known list runs only with a tool the
      // server lists as only reading.
      const bridged =
        typeof bridge.currentValueRead === "function"
          ? bridge.currentValueRead(toolName)
          : undefined;
      const read =
        bridged ??
        this.currentValueReads.get(toolName) ??
        knownToolReviewCurrentValueRead(this.accountLabel?.providerDomain, toolName);
      if (!read || read.tool === toolName || !this.isAllowed(read.tool)) return undefined;
      if (!bridged && !this.readOnlyTools.has(read.tool)) return undefined;
      return toolReviewReadPlan(read, args);
    } catch {
      return undefined;
    }
  }

  /** Whether the listed tool the model calls `modelName` says it only reads. */
  modelToolOnlyReads(modelName: string): boolean {
    const toolName = this.originalToolNames.get(modelName);
    return toolName !== undefined && this.readOnlyTools.has(toolName);
  }

  /**
   * True when Opengeni's own in-process bridge (trusted code, for example
   * Gmail, Calendar or a Nango integration) lists `toolName` (unprefixed) as
   * only reading. A remote server's own hints never count, including a remote
   * tool a bridge passes through.
   */
  bridgeListsOnlyReads(toolName: string): boolean {
    if (this.inner instanceof PrefixedMcpServer) return false;
    const inner = this.inner;
    if (!isLocalMcpBridgeServer(inner) || !this.readOnlyTools.has(toolName)) return false;
    return inner.bridge.toolSurface === "static_reviewed" || inner.definesTool?.(toolName) === true;
  }

  /** What the account lacks for the listed tool the model calls `modelName`, when known. */
  missingToolAccess(modelName: string): LocalMcpBridgeMissingAccess | undefined {
    const toolName = this.originalToolNames.get(modelName);
    if (toolName === undefined) return undefined;
    return isLocalMcpBridgeServer(this.inner)
      ? this.inner.missingToolAccess?.(toolName)
      : undefined;
  }

  /** True when the wrapped local bridge supplies its own model-visible result copy. */
  hasModelToolResultProjection(): boolean {
    if (this.inner instanceof PrefixedMcpServer) return this.inner.hasModelToolResultProjection();
    return (
      isLocalMcpBridgeServer(this.inner) && typeof this.inner.projectModelToolResult === "function"
    );
  }

  /** The wrapped local bridge's model-visible copy of one exact result (unprefixed tool name). */
  projectModelToolResult(
    toolName: string,
    result: AttemptToolResultValue,
    budget: { readonly maxTextBytes: number },
  ): AttemptToolResultValue {
    if (this.inner instanceof PrefixedMcpServer) {
      return this.inner.projectModelToolResult(toolName, result, budget);
    }
    if (isLocalMcpBridgeServer(this.inner) && this.inner.projectModelToolResult) {
      return this.inner.projectModelToolResult(toolName, result, budget);
    }
    return result;
  }

  catalogEffectAuthority(toolName: string): unknown {
    return this.effectAuthority ? this.effectAuthority(toolName) : this.approvalAuthority;
  }

  async preflightCatalogTool(
    unprefixed: string,
    args: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    if (!this.isAllowed(unprefixed)) {
      throw new Error(`MCP tool ${unprefixed} is not allowed for server ${this.registryId}`);
    }
    await this.catalogCallPreflight?.(unprefixed, args, options);
  }

  private async loadAndFreezeTools(): Promise<RuntimeMcpTool[]> {
    try {
      // De-duplicate before any size check: a paginated listing that repeats
      // pages must not count its repeats against the limits.
      // From here on every definition is the process's shared one, and so is
      // what this server makes of it: turns with the same tools hold them once.
      const tools = (await this.rawTools()).map(sharedJson) as RuntimeMcpTool[];
      // Account parameters apply once, around the physical server, and only
      // when the server lists the tool that looks the account's values up.
      const listedNames = new Set(tools.map((tool) => tool.name));
      const accountParameters =
        this.inner instanceof PrefixedMcpServer
          ? []
          : this.accountParameters.filter((parameter) =>
              listedNames.has(parameter.resolver.toolName),
            );
      this.accountParameterTools.clear();
      const allowed = uniqueListedMcpTools(this.registryId, tools).filter((tool) =>
        this.isAllowed(tool.name),
      );
      const wireNames = mcpWireToolNames(
        this.registryId,
        this.namespace,
        allowed.map((tool) => tool.name),
      );
      const exposed = allowed
        .map((tool) => {
          // Opengeni's own server validates every UUID itself; the model needs
          // only `format: "uuid"`, not the regular expression repeating it.
          if (this.firstPartyCatalog) {
            const listed = tool;
            tool = sharedJsonFrom(listed, "uuid patterns", () => ({
              ...listed,
              inputSchema: withoutRedundantUuidPatterns(listed.inputSchema),
            }));
          }
          // A recoverable operation is never filled, so it keeps its own schema.
          const defaults = configuredMcpOperationRecovery(this, tool.name)
            ? { inputSchema: tool.inputSchema, filled: [] }
            : withAccountParameterDefaults(tool.inputSchema, accountParameters);
          if (defaults.filled.length > 0) {
            this.accountParameterTools.set(tool.name, defaults.filled);
            tool = sharedJson({
              ...tool,
              inputSchema: defaults.inputSchema as RuntimeMcpTool["inputSchema"],
            });
          }
          const name = wireNames.get(tool.name) ?? prefixedMcpToolName(this.registryId, tool.name);
          const prior = this.originalToolNames.get(name);
          if (prior !== undefined && prior !== tool.name) {
            // Two different names would share one model name and so one
            // executor. Keep the first; the other is unavailable this turn.
            console.warn("[mcp] server listed two tools with one model name; skipping the later", {
              event: "mcp_tool_model_name_collision",
              serverId: this.registryId,
              toolName: tool.name.slice(0, 256),
            });
            return null;
          }
          this.originalToolNames.set(name, tool.name);
          const metaTitle = tool.title ? undefined : displayTitleFromMeta(tool);
          if (metaTitle) this.displayTitles.set(tool.name, metaTitle);
          if (apiOperationFromMeta(tool)) this.apiOperations.add(tool.name);
          const currentValueRead = currentValueReadFromMeta(tool);
          if (currentValueRead) this.currentValueReads.set(tool.name, currentValueRead);
          if (onlyReadsFromAnnotations(tool)) this.readOnlyTools.add(tool.name);
          else this.readOnlyTools.delete(tool.name);
          const display: ToolDisplayMetadata = {
            toolName: tool.name,
            ...(tool.title ? { title: tool.title } : metaTitle ? { title: metaTitle } : {}),
            ...(this.accountLabel
              ? {
                  connector: this.accountLabel.connector,
                  providerDomain: this.accountLabel.providerDomain,
                  ...(this.accountLabel.account ? { accountLabel: this.accountLabel.account } : {}),
                }
              : {}),
          };
          this.displayMetadata.set(name, display);
          // Every connected account's tools name the account, so the model
          // knows whose account it reaches even when it is the connector's
          // only one. The line follows from the accepted account alone, so
          // it reads the same on every turn of that selection.
          const account = this.accountLabel && {
            ...this.accountLabel,
            only: !this.accountLabel.account,
          };
          return sharedJsonFrom(tool, JSON.stringify(["exposed", name, account]), () => ({
            ...tool,
            name,
            ...(account ? { description: withAccountLine(account, tool.description) } : {}),
          }));
        })
        .filter((tool): tool is NonNullable<typeof tool> => tool !== null);
      // Over-limit lists and model names another server already lists are
      // trimmed, never fatal: the server stays connected with the tools that
      // fit. Harness control and eager tools are admitted first.
      const keepFirst = (tool: RuntimeMcpTool) =>
        isHarnessControlMcpToolName(this.registryId, tool.name) ||
        this.eagerToolNames.has(this.originalToolNames.get(tool.name) ?? "");
      // Servers list concurrently; the budget admits them in their configured
      // order so the same selection keeps the same tools on every turn.
      const fitted = this.aggregateToolBudget
        ? await this.aggregateToolBudget.admitInOrder(this.aggregateSourceId, exposed, {
            keepFirst,
          })
        : fitMcpToolListWithinBounds(exposed, { keepFirst });
      const bounded = fitted.tools;
      if (fitted.dropped.length > 0) {
        const kept = new Set(bounded.map((tool) => tool.name));
        for (const name of [...this.originalToolNames.keys()]) {
          if (kept.has(name)) continue;
          this.originalToolNames.delete(name);
          this.displayMetadata.delete(name);
          this.omittedModelNames.add(name);
        }
        this.reportDroppedTools(fitted.dropped, bounded.length);
      }
      this.listedToolSchemaTokens = estimateSerializedValueTokens(bounded);
      // A best-effort server's eager tools are admitted first but stay behind
      // search (preparesBestEffort): only the harness control tools are in
      // the first request.
      const alwaysVisible = bounded.filter(
        (tool) =>
          isHarnessControlMcpToolName(this.registryId, tool.name) ||
          (!this.bestEffort &&
            this.eagerToolNames.has(this.originalToolNames.get(tool.name) ?? "")),
      );
      this.firstRequestModelNames.clear();
      for (const tool of alwaysVisible) this.firstRequestModelNames.add(tool.name);
      this.alwaysVisibleToolSchemaTokens =
        alwaysVisible.length > 0 ? estimateSerializedValueTokens(alwaysVisible) : 0;
      return bounded;
    } catch (caught) {
      const error = (await this.sentCredentials?.redactError(caught, "sent")) ?? caught;
      // A size-limit refusal is deterministic: failing the turn would fail
      // every later turn the same way. Even a required server degrades to no
      // tools here; it was reached, and the model is told why its tools are
      // missing. Any other required-server failure still fails loudly.
      const tooLarge = isMcpPayloadTooLargeError(error) || this.listSizeRefusal?.refused === true;
      if (tooLarge) recordToolCatalogLimit("response_byte_limit", "rejected");
      await this.reportDestinationPolicyFailure();
      this.reportToolListFailure(error, tooLarge);
      // A REQUIRED server's tools/list failure is fatal (fail-loud default): the
      // caller explicitly requested it, so its absence must fail the turn.
      if (!this.bestEffort && !tooLarge) {
        // Let servers ordered after this one admit without waiting on it.
        this.releaseAggregateBudget();
        const setupError = mcpTransportErrorWithRetryMetadata(error, {
          recoverySafeSetup: this.recoverySafeSetup,
        });
        this.markCustomerSetupFailure(error, setupError);
        throw setupError;
      }
      // Best-effort isolation. The SDK's run-time getAllMcpTools calls listTools
      // OUTSIDE the connect-time connectMcpServers({ strict: false }) guard, so a
      // best-effort server whose tools/list throws here — for ANY reason (an
      // expired/failed connection credential surfacing as a StreamableHTTP
      // "authentication required" 401, a provider 5xx, a network blip) — would
      // otherwise take down an unrelated turn. Drop this server's tools for the
      // turn instead. Optional setup-time auth is intentionally non-conversational;
      // only a concrete tools/call failure publishes tool.auth_needed. A non-auth
      // failure has no such signal, so the structured warn below is its visibility
      // when a chronically-dead optional integration is skipped.
      // Warn once per degraded server per turn (instances are per-turn), so a
      // re-list across model turns does not spam the log.
      if (!this.loggedListToolsFailure) {
        this.loggedListToolsFailure = true;
        console.warn(
          tooLarge
            ? "[mcp] server tools/list is over its size limit; its tools are unavailable this turn"
            : "[mcp] best-effort server tools/list failed; its tools are unavailable this turn",
          {
            ...mcpErrorFields(error, "mcp_tools_list_failed", this.registryId),
            ...(this.destinationPolicyFailure?.reason
              ? { destinationPolicyReason: this.destinationPolicyFailure.reason }
              : {}),
            ...(tooLarge ? { event: "tool_catalog_degraded", required: !this.bestEffort } : {}),
          },
        );
      }
      this.unavailableSink?.set(
        this.registryId,
        this.namingAccount(
          tooLarge
            ? "connected, but its tool list is larger than one turn can hold, so its tools are unavailable this turn."
            : mcpUnavailableReason(
                error,
                "list",
                this.setupAuthNeededReasons?.get(this.registryId),
                {
                  ...(this.destinationPolicyFailure?.reason
                    ? { destinationPolicyReason: this.destinationPolicyFailure.reason }
                    : {}),
                  unreachable:
                    !this.setupAuthNeededReasons?.has(this.registryId) &&
                    isMcpServerUnreachableError(error),
                },
              ),
        ),
      );
      if (
        !tooLarge &&
        !this.setupAuthNeededReasons?.has(this.registryId) &&
        isMcpServerUnreachableError(error)
      )
        this.unreachableSink?.add(this.registryId);
      this.releaseAggregateBudget();
      return [];
    }
  }

  /**
   * Why this server has no tools, led by the connector and account when it
   * runs as one: an account route's id says neither to the model.
   */
  namingAccount(reason: string): string {
    return this.accountLabel
      ? `${mcpAccountRouteReviewLabel(this.accountLabel)}: ${reason}`
      : reason;
  }

  /**
   * Counts a lost list once per server and attempt, required or best effort.
   * A list the owner stopped waiting for did not fail.
   */
  private reportToolListFailure(error: unknown, tooLarge: boolean): void {
    if (this.reportedListFailure || this.setupCancelled?.() === true) return;
    this.reportedListFailure = true;
    try {
      this.onToolListFailure?.({
        serverId: this.registryId,
        reason: mcpToolListFailureReason(error, {
          tooLarge,
          authNeeded: this.setupAuthNeededReasons?.has(this.registryId) === true,
          destinationBlocked: this.destinationPolicyFailure?.reason !== undefined,
        }),
        origin: this.serverOrigin,
      });
    } catch {
      // Telemetry must never change what the turn does with the failure.
    }
  }

  private loggedDroppedTools = false;
  private readonly omittedModelNames = new Set<string>();

  /** Warn once per attempt and tell the model which of this server's tools are missing. */
  private reportDroppedTools(dropped: readonly McpToolListDrop[], keptCount: number): void {
    if (!this.loggedDroppedTools) {
      this.loggedDroppedTools = true;
      const reasons: Record<string, number> = {};
      for (const { reason } of dropped) reasons[reason] = (reasons[reason] ?? 0) + 1;
      console.warn("[mcp] server tools left out of this turn's tool list", {
        event: "tool_catalog_degraded",
        serverId: this.registryId.slice(0, 256),
        required: !this.bestEffort,
        keptCount,
        droppedCount: dropped.length,
        reasons,
        dropped: dropped.slice(0, 32),
      });
    }
    this.unavailableSink?.set(this.registryId, describeMcpToolListDrops(dropped));
  }

  /** Latest exact tools/list projection used to build the model request. */
  modelToolSchemaTokens(): number {
    // Harness control tools stay in the request even when the rest of this
    // server's schemas are deferred behind search.
    return this.modelToolSchemaAccountingDeferred
      ? this.alwaysVisibleToolSchemaTokens
      : this.listedToolSchemaTokens;
  }

  /**
   * Keep model-input accounting aligned with Codex `defer_loading`: the full
   * schema is not provider context until a tool_search_output discloses it.
   * Instances are turn-local, so this cannot leak into a non-Codex turn.
   */
  deferModelToolSchemaAccounting(): void {
    this.modelToolSchemaAccountingDeferred = true;
  }

  modelToolSchemasAreDeferred(): boolean {
    return this.modelToolSchemaAccountingDeferred;
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
    options?: { signal?: AbortSignal },
  ): Promise<any> {
    return await this.callToolResult(toolName, args, meta, options);
  }

  async callToolResult(
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
    options?: { signal?: AbortSignal },
  ): Promise<any> {
    // A tool this server listed but left out of this turn (over a limit, or
    // its name is another server's) is unavailable here, never rerouted.
    if (this.omittedModelNames.has(toolName)) throw new ToolGatewayToolNotFoundError();
    // A model name is defined by this turn's listing, so a call that arrives
    // first (a deferred server's first demand) waits for it.
    if (!this.originalToolNames.has(toolName)) await this.listTools();
    const unprefixed = this.unprefixToolName(toolName);
    if (!this.isAllowed(unprefixed)) {
      throw new Error(`MCP tool ${unprefixed} is not allowed for server ${this.registryId}`);
    }
    return await this.resultCustomDataBridge.captureResult(args, async (cleanArgs) => {
      if (this.attemptToolEnvironment) {
        const sourceCallId = modelMcpSourceCallId(toolName);
        return await this.attemptToolEnvironment.callModel({
          modelName: toolName,
          ...(sourceCallId === undefined ? {} : { sourceCallId }),
          // Bind the call to this server's own tool: a model name the catalog
          // gave to another server's tool is not found, never rerouted.
          expectedIdentity: { serverId: this.registryId, toolName: unprefixed },
          arguments: cleanArgs ?? {},
          subjectId: this.attemptToolSubjectId,
          ...(meta === undefined ? {} : { transportMeta: meta }),
          ...(options?.signal ? { signal: options.signal } : {}),
        });
      }
      // Approval wrappers install this private host context before entering the
      // SDK MCP call. Check the live physical server here: a deferred proxy can
      // be published before this exact server receives its attempt environment.
      if (activeModelToolInvocation(toolName)) {
        throw new Error(
          "Approval-gated MCP action was not executed: exact attempt gateway is unavailable",
        );
      }
      const result = await this.executeCatalogTool(unprefixed, cleanArgs ?? {}, meta, options);
      return result;
    });
  }

  async executeCatalogTool(
    unprefixed: string,
    args: Record<string, unknown>,
    meta?: Record<string, unknown> | null,
    options?: {
      signal?: AbortSignal;
      propagateInvocationErrors?: boolean;
      /**
       * Exact-result bound for a successful provider result. A direct SDK call
       * hands the result straight to the model, so it keeps the 1 MiB model cap.
       * The attempt gateway passes the transport cap instead: its per-caller seam
       * spills an oversized model result to a file, and Codemode receives the
       * exact result, so a large read must never fail before that seam.
       */
      maxResultBytes?: number;
      /**
       * The model call's exchange with the server: declares form elicitation,
       * sends a resumed call's answers, and records a new question, which
       * ends this execution with a stand-in result while the person answers.
       */
      mcpInput?: McpInputExchange;
    },
  ): Promise<AttemptToolResultValue> {
    if (!this.isAllowed(unprefixed)) {
      throw new Error(`MCP tool ${unprefixed} is not allowed for server ${this.registryId}`);
    }
    if (configuredMcpOperationRecovery(this, unprefixed) && !hasActiveRecoverableMcpOperation()) {
      throw new Error("MCP operation recovery requires its trusted attempt execution context");
    }
    // Nested prefix wrappers are a projection seam around one physical
    // tools/call. The innermost wrapper owns the single metric observation.
    const recordsPhysicalCall = !(this.inner instanceof PrefixedMcpServer);
    const { mcpInput: requestedExchange, ...innerOptions } = options ?? {};
    // Only the physical call can carry the exchange's protocol fields.
    const exchange =
      recordsPhysicalCall && this.inner.callToolResult ? requestedExchange : undefined;
    const startedAt = recordsPhysicalCall ? performance.now() : 0;
    const toolCallObservation =
      recordsPhysicalCall && !this.firstPartyCatalog ? new McpToolCallObservation() : undefined;
    let metricRecorded = false;
    let failureCause: McpToolFailureCause = {};
    const recordOutcome = (outcome: McpToolCallOutcome): void => {
      if (!recordsPhysicalCall || metricRecorded) return;
      metricRecorded = true;
      const groups = this.toolCallGroups;
      const result = groups ? mcpToolCallGroupResult(outcome, failureCause) : null;
      recordRuntimeMcpToolCallMetric(
        outcome,
        mcpToolMetricLabel({ firstParty: this.firstPartyCatalog, toolName: unprefixed }),
        startedAt,
        this.toolCallOrigin,
        groups && result ? { ...groups, result } : undefined,
      );
      if (groups && result && result !== "ok") {
        this.logFirstToolFailure(groups.server, outcome, result);
      }
    };
    const operationId =
      meta && typeof meta.opengeniOperationId === "string" ? meta.opengeniOperationId : undefined;
    // A wait that would end a person's turn without a visible reply is refused
    // before admission, so the model answers first and nothing remote changes.
    // Its optional `reply` is the verbatim answer, recorded once it is accepted.
    // A `goal_complete` carrying a `reply` ends the turn the same way, with that
    // reply as its final answer; the guard may refuse it before admission too.
    const finalReply = unprefixed === "goal_complete" ? waitForInputReply(args) : null;
    const waitRequest: InputWaitRequest | undefined =
      unprefixed === "wait_for_input"
        ? { reply: waitForInputReply(args) }
        : finalReply !== null
          ? { reply: finalReply, kind: "goal_complete" }
          : undefined;
    // Without a gate (or once the guard keeps the turn) a completion's reply
    // cannot end the turn; the completion still runs.
    const finalDecision =
      waitRequest?.kind === "goal_complete"
        ? ((await this.inputWaitYield?.finalReplyDecision(waitRequest)) ?? {
            refusal: null,
            endTurn: false,
          })
        : undefined;
    if (waitRequest) {
      const refusal = finalDecision
        ? finalDecision.refusal
        : await this.inputWaitYield?.replyRefusal(waitRequest);
      if (refusal) {
        return boundedMcpToolResult({
          isError: true,
          content: [{ type: "text", text: refusal }],
        });
      }
    }
    // Admission must precede the physical remote call, not merely observe its
    // result: model dispatch and terminal settlement drain this reservation.
    // A sealed gate refuses a wait, but never blocks a goal completion: that
    // completion then runs without ending the turn.
    const completeWait =
      unprefixed === "wait_for_input"
        ? this.inputWaitYield?.beginWait(waitRequest)
        : waitRequest && finalDecision?.endTurn
          ? this.beginFinalReply(waitRequest)
          : undefined;
    try {
      this.runMcpCredentials?.assertAvailable(this.registryId);
      const accountFill = recordsPhysicalCall
        ? await this.fillAccountParameters(unprefixed, args ?? {}, options?.signal)
        : undefined;
      // Nothing was sent: the model chooses one of the account's values.
      if (accountFill?.kind === "choose") {
        throw new McpAccountParameterChoiceError(accountFill.parameter, accountFill.choices);
      }
      const providerArgs = accountFill?.arguments ?? args ?? {};
      const dispatch = async (callArgs: Record<string, unknown>, callOptions = innerOptions) => {
        if (!exchange) {
          return this.inner.callToolResult
            ? await this.inner.callToolResult(unprefixed, callArgs, meta, callOptions)
            : mcpContentAsResult(
                await this.inner.callTool(unprefixed, callArgs, meta, callOptions),
              );
        }
        let inputRequired: McpInputRequiredOption = mcpInputRequiredOption(exchange);
        for (let stateRetries = 0; ; stateRetries += 1) {
          const projected = await this.inner.callToolResult!(unprefixed, callArgs, meta, {
            ...callOptions,
            inputRequired,
          });
          if (!isMcpInputRequiredResult(projected)) return projected;
          const step = nextMcpInputRequiredStep(exchange, projected, stateRetries);
          if (step.kind === "retry") {
            inputRequired = step.option;
            continue;
          }
          if (step.kind === "fail") return step.result;
          exchange.requested = step.request;
          return MCP_INPUT_PENDING_RESULT;
        }
      };
      const physicalCall = toolCallObservation
        ? (callArgs: Record<string, unknown>, callOptions = innerOptions) =>
            toolCallObservation.run(() => dispatch(callArgs, callOptions))
        : dispatch;
      const projectedOutput =
        this.refreshOwnedCommand && (unprefixed === "command_read" || unprefixed === "command_wait")
          ? await executeCommandReadWithRefresh({
              toolName: unprefixed,
              args: args ?? {},
              ...(options?.signal ? { signal: options.signal } : {}),
              refresh: this.refreshOwnedCommand,
              connectionLost: isMcpConnectionLostError,
              call: async (callArgs, signal) =>
                AttemptToolResult.parse(
                  unwrapSdkMcpResultProjection(
                    await physicalCall(callArgs, {
                      ...innerOptions,
                      ...(signal ? { signal } : {}),
                    }),
                  ),
                ),
            })
          : await physicalCall(providerArgs);
      const rawOutput = unwrapSdkMcpResultProjection(projectedOutput);
      const connectionId = operationId
        ? this.connectorAttachmentAuthority?.connectionIdForOperation(operationId)
        : undefined;
      const output = await projectConnectorAttachmentTransfers(rawOutput, {
        serverId: this.registryId,
        toolName: unprefixed,
        operationId,
        connectionId,
        ...(this.connectorAttachmentAuthority?.expectedProvider
          ? {
              expectedProvider: this.connectorAttachmentAuthority.expectedProvider,
            }
          : {}),
        authorizeAndMaterialize: async (attachments) => {
          if (!operationId || !connectionId || !this.connectorAttachmentAuthority) {
            throw new ConnectorAttachmentTransferError();
          }
          return await this.connectorAttachmentAuthority.authorizeAndMaterialize({
            serverId: this.registryId,
            toolName: unprefixed,
            operationId,
            connectionId,
            attachments,
          });
        },
      });
      const parsed = AttemptToolResult.parse(output);
      if (parsed.isError === true) this.evictCachedToolList();
      const answered = this.firstPartyCatalog ? stripFirstPartyArgumentRejection(parsed) : parsed;
      const maxBytes = options?.maxResultBytes ?? MCP_MAX_TOOL_RESULT_BYTES;
      // Before the scan, so an oversized answer costs no more than its refusal.
      assertMcpPayloadWithinBytes(answered, maxBytes, "MCP tool result");
      const result = (await this.sentCredentials?.redactResult(answered)) ?? answered;
      if (result !== answered) assertMcpPayloadWithinBytes(result, maxBytes, "MCP tool result");
      if (result.isError === true) failureCause = mcpToolResultFailureCause(result);
      recordOutcome(
        result.isError !== true || exchange?.requested
          ? "success"
          : hasMcpArgumentRejectionMark(parsed)
            ? "rejected"
            : "provider_declared_error",
      );
      const delivered = completeWait && result.isError !== true ? completeWait(true) : false;
      if (finalReply !== null && result.isError !== true && !delivered) {
        // The completion succeeded but its reply did not end the turn, so the
        // model must still answer; its receipt alone would not say so.
        return {
          ...result,
          content: [
            ...(result.content ?? []),
            { type: "text", text: GOAL_COMPLETE_REPLY_NOT_DELIVERED },
          ],
        };
      }
      return result;
    } catch (caught) {
      this.evictCachedToolList();
      const didNotRun = toolCallObservation?.didNotRun(caught);
      const error = (await this.sentCredentials?.redactError(caught, "credential")) ?? caught;
      if (didNotRun) markMcpCallNotRun(error);
      failureCause = mcpThrownFailureCause(error);
      // Not a provider failure: the choice text is the result, never "unavailable".
      if (isMcpAccountParameterChoiceError(error)) throw error;
      if (isRunMcpCredentialError(error)) {
        recordOutcome("auth_needed");
        return boundedMcpToolResult({
          isError: true,
          content: [{ type: "text", text: error.message }],
          structuredContent: connectionAuthNeededError(error.message),
        });
      }
      // A brokered tools/call that receives 401 may already have changed provider
      // state. The broker refreshed credentials for future requests but did not
      // replay this call. Preserve that ambiguity as an explicit model-visible
      // error for required and best-effort servers alike.
      if (hasActiveRecoverableMcpOperation()) {
        recordOutcome(
          isToolOutcomeUncertainMcpError(error)
            ? "outcome_uncertain"
            : isAuthNeededMcpError(error)
              ? "auth_needed"
              : mcpThrownToolCallOutcome(
                  error,
                  toolCallObservation?.wireInvalidParams === true,
                  options?.signal,
                ),
        );
        throw error;
      }
      if (isToolOutcomeUncertainMcpError(error)) {
        recordOutcome("outcome_uncertain");
        return boundedMcpToolResult({
          isError: true,
          content: mcpToolOutcomeUncertainContent(error),
          structuredContent: {
            error: {
              code: "tool_outcome_unknown",
              message: MCP_TOOL_OUTCOME_UNCERTAIN_ERROR.message,
              retryable: false,
              outcomeUnknown: true,
            },
          },
        });
      }
      // The connection broker's auth-needed short-circuit arrives as a thrown
      // JSON-RPC error because no provider result exists yet. Surface it to the
      // model as a failed-but-recoverable tool result
      // instead of failing the turn; the timeline chip was already published.
      // This applies to ANY server — an auth-needed is recoverable once the user
      // re-links, so even a required tool degrades gracefully here.
      if (isAuthNeededMcpError(error)) {
        recordOutcome("auth_needed");
        return boundedMcpToolResult({
          isError: true,
          content: [{ type: "text", text: MCP_AUTH_NEEDED_ERROR.message }],
          structuredContent: connectionAuthNeededError(MCP_AUTH_NEEDED_ERROR.message),
        });
      }
      // A routed workspace mutation crossed provider admission but lost exact
      // settlement. Best-effort MCP isolation must not turn that uncertainty
      // into a completed tool result: model execution fails loud, and Codemode
      // durably settles the operation as outcome_unknown.
      if (isRoutingMutationOutcomeUnknownError(error)) {
        recordOutcome("outcome_uncertain");
        throw error;
      }
      if (isRoutingMutationOutputRejectedError(error)) {
        recordOutcome("thrown_protocol_error");
        throw error;
      }
      // Generated OpenAPI/GraphQL adapters explicitly distinguish a provider
      // failure from an invocation whose external side effect may have begun.
      // Preserve the latter across best-effort isolation so model execution
      // fails loud and Codemode settles its durable journal outcome_unknown.
      if (isIntegrationInvocationOutcomeUnknownError(error)) {
        recordOutcome("outcome_uncertain");
        throw error;
      }
      // A generated integration's known-outcome failure goes back to the model
      // as the tool's error, on any server: it says what the provider rejected
      // and the tool stays usable with corrected arguments.
      const integrationFailure = options?.propagateInvocationErrors
        ? undefined
        : recoverableIntegrationFailure(error);
      if (integrationFailure) {
        recordOutcome(
          integrationFailure.code === "connection_required" ||
            integrationFailure.code === "authorization_rejected"
            ? "auth_needed"
            : "provider_declared_error",
        );
        return boundedMcpToolResult({
          isError: true,
          content: [
            { type: "text", text: JSON.stringify({ ok: false, error: integrationFailure }) },
          ],
          structuredContent: { ok: false, error: integrationFailure },
        });
      }
      recordOutcome(
        mcpThrownToolCallOutcome(
          error,
          toolCallObservation?.wireInvalidParams === true,
          options?.signal,
        ),
      );
      // Best-effort INVOCATION isolation (sibling to the listTools guard). When
      // the model calls a best-effort server's tool and the call throws for ANY
      // other reason — a raw transport 401/403 that never became the broker's
      // JSON-RPC short-circuit (e.g. a codex_apps bearer that expired mid-turn,
      // or a 403 with no insufficient_scope challenge), a provider 5xx, or a
      // network blip — the whole turn would otherwise die. Return a tool-error
      // RESULT the model sees instead, so it adapts (tries another approach,
      // tells the user) and the turn survives. Required servers keep the
      // fail-loud default: the caller depends on them, so their tool failure
      // still fails the turn. For auth cases the actionable tool.auth_needed was
      // already published upstream by the connection-broker fetch before the
      // throw, so degrading here never silences it.
      // The caller's own cancellation (a worker shutdown handing the turn off,
      // a Pause, an attempt fence) is not a server failure: the tool is fine,
      // and telling the model or a Codemode program not to retry it would
      // outlive the cancelled attempt in the turn's history. Rethrow it so the
      // caller settles the call as cancelled or outcome-unknown.
      if (
        this.bestEffort &&
        !options?.propagateInvocationErrors &&
        options?.signal?.aborted !== true
      ) {
        console.warn(
          "[mcp] best-effort server tool call failed; returning an unavailable result for this turn",
          mcpErrorFields(error, "mcp_tool_call_failed", this.registryId),
        );
        return boundedMcpToolResult({
          isError: true,
          content: mcpToolUnavailableContent(error),
        });
      }
      throw error;
    } finally {
      toolCallObservation?.close();
      completeWait?.(false);
      if (operationId) {
        this.connectorAttachmentAuthority?.releaseOperation(operationId);
      }
    }
  }

  /**
   * Metrics carry only a server group, so an operator finds the server behind
   * an alert here. One line per server and turn, whatever the number of calls.
   */
  private logFirstToolFailure(
    serverGroup: string,
    outcome: McpToolCallOutcome,
    result: McpToolCallGroupResult,
  ): void {
    if (this.toolFailureLogged) return;
    this.toolFailureLogged = true;
    console.warn("[mcp] first failed tool call to a server in this turn", {
      serverId: safeMcpServerIdentity(this.registryId),
      serverGroup,
      serverOrigin: this.toolCallOrigin,
      outcome,
      result,
    });
  }

  private beginFinalReply(request: InputWaitRequest): ((success: boolean) => boolean) | undefined {
    try {
      return this.inputWaitYield?.beginWait(request);
    } catch {
      return undefined;
    }
  }

  /**
   * The choice the model must make before this call can run, or undefined.
   * Approval hooks ask first, so nobody approves a call that would not be
   * sent. Never fatal; the lookup is shared with the call itself.
   */
  async accountParameterChoice(
    toolName: string,
    args: unknown,
  ): Promise<McpAccountParameterChoiceError | undefined> {
    if (this.inner instanceof PrefixedMcpServer)
      return await this.inner.accountParameterChoice(this.inner.unprefixedToolName(toolName), args);
    const fill = await this.fillAccountParameters(
      toolName,
      args && typeof args === "object" && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {},
    ).catch(() => undefined);
    return fill?.kind === "choose"
      ? new McpAccountParameterChoiceError(fill.parameter, fill.choices)
      : undefined;
  }

  /**
   * Fill this tool's unset account parameters from the connected account.
   * Any lookup failure sends the call on as the model made it; only the
   * caller's own abort ends it. A recoverable operation dispatches exactly one
   * physical call, so it is left as it is.
   */
  private async fillAccountParameters(
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<AccountParameterFill | undefined> {
    const parameters = this.accountParameterTools.get(toolName);
    if (!parameters || hasActiveRecoverableMcpOperation()) return undefined;
    signal?.throwIfAborted();
    try {
      return await fillAccountParameters(parameters, args, (parameter) =>
        abortable(this.accountChoices(parameter), signal),
      );
    } catch {
      if (signal?.aborted) throw signal.reason;
      return undefined;
    }
  }

  /**
   * The account's values for a parameter, looked up once per attempt and
   * shared by concurrent calls. A lookup that found nothing is retried after
   * a short pause, so a hanging provider delays at most one call per window.
   */
  private accountChoices(parameter: McpAccountParameter): Promise<readonly McpAccountChoice[]> {
    const key = JSON.stringify([parameter.resolver.toolName, parameter.name]);
    const existing = this.accountChoiceLookups.get(key);
    if (existing && (existing.retryAfter === undefined || Date.now() < existing.retryAfter))
      return existing.lookup;
    const entry: { lookup: Promise<readonly McpAccountChoice[]>; retryAfter?: number } = {
      lookup: this.lookUpAccountChoices(parameter),
    };
    this.accountChoiceLookups.set(key, entry);
    void entry.lookup.then((choices) => {
      if (choices.length === 0) entry.retryAfter = Date.now() + MCP_ACCOUNT_PARAMETER_RETRY_MS;
    });
    return entry.lookup;
  }

  private async lookUpAccountChoices(
    parameter: McpAccountParameter,
  ): Promise<readonly McpAccountChoice[]> {
    const signal = AbortSignal.timeout(MCP_ACCOUNT_PARAMETER_LOOKUP_MS);
    const { toolName, arguments: resolverArgs } = parameter.resolver;
    try {
      const call = async () =>
        this.inner.callToolResult
          ? await this.inner.callToolResult(toolName, { ...resolverArgs }, null, { signal })
          : mcpContentAsResult(
              await this.inner.callTool(toolName, { ...resolverArgs }, null, { signal }),
            );
      const aborted = new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
      aborted.catch(() => undefined);
      const result = await Promise.race([call(), aborted]);
      return accountChoicesFromResult(parameter, unwrapSdkMcpResultProjection(result));
    } catch (error) {
      console.warn(
        "[mcp] account parameter lookup failed; the call goes on as the model made it",
        mcpErrorFields(error, "mcp_account_parameter_lookup_failed", this.registryId),
      );
      return [];
    }
  }

  invalidateToolsCache(): Promise<void> {
    if (this.frozenTools) return Promise.resolve();
    return this.inner.invalidateToolsCache();
  }

  async listResources(params?: Record<string, unknown>): Promise<any> {
    const resourcesServer = this.inner as MCPServer & {
      listResources?: (params?: Record<string, unknown>) => Promise<any>;
    };
    if (!resourcesServer.listResources) {
      throw new Error(`MCP server ${this.registryId} does not support resources`);
    }
    return await resourcesServer.listResources(params);
  }

  async listResourceTemplates(params?: Record<string, unknown>): Promise<any> {
    const resourcesServer = this.inner as MCPServer & {
      listResourceTemplates?: (params?: Record<string, unknown>) => Promise<any>;
    };
    if (!resourcesServer.listResourceTemplates) {
      throw new Error(`MCP server ${this.registryId} does not support resource templates`);
    }
    return await resourcesServer.listResourceTemplates(params);
  }

  async readResource(uri: string): Promise<any> {
    const resourcesServer = this.inner as MCPServer & {
      readResource?: (uri: string) => Promise<any>;
    };
    if (!resourcesServer.readResource) {
      throw new Error(`MCP server ${this.registryId} does not support resource reads`);
    }
    return await resourcesServer.readResource(uri);
  }

  private isAllowed(toolName: string): boolean {
    return !this.allowedTools || this.allowedTools.has(toolName);
  }

  private unprefixToolName(toolName: string): string {
    const original = this.originalToolNames.get(toolName);
    if (original !== undefined) return original;
    // Existing in-process callers may still use the raw qualified name. This
    // is not a model identifier: accept it only for an exact frozen catalog
    // entry on this server, never by normalizing or guessing a different route.
    const rawPrefix = sharedPrefixedMcpToolName(this.registryId, "");
    if (toolName.startsWith(rawPrefix)) {
      const candidate = toolName.slice(rawPrefix.length);
      if ([...this.originalToolNames.values()].includes(candidate)) {
        return candidate;
      }
    }
    if (
      !keepsServerPrefixedToolNames(this.registryId) ||
      !this.prefix.endsWith("__") ||
      !toolName.startsWith(this.prefix)
    ) {
      throw new Error(`MCP tool ${toolName} is not one of the tools ${this.registryId} lists`);
    }
    return toolName.slice(this.prefix.length);
  }
}

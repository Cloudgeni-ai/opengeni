import { resolveCatalogTool } from "./tool-reference";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import {
  ATTEMPT_TOOL_CATALOG_VERSION,
  ATTEMPT_TOOL_CATALOG_MAX_BYTES,
  AttemptToolCall,
  AttemptToolCatalog,
  AttemptToolResult,
  CodemodeCallSubmission,
  CodemodeOperation,
  CodemodeDispatchAck,
  CodemodeDispatchRequest,
  type AttemptToolCall as AttemptToolCallValue,
  AttemptToolCaller,
  type AttemptToolCatalog as AttemptToolCatalogValue,
  type AttemptToolCatalogEntry as AttemptToolCatalogEntryValue,
  type AttemptToolIdentity,
  type AttemptToolResult as AttemptToolResultValue,
  type CodemodeDispatchAck as CodemodeDispatchAckValue,
  type CodemodeDispatchRequest as CodemodeDispatchRequestValue,
  type CodemodeOperation as CodemodeOperationValue,
} from "@opengeni/contracts";
import {
  ToolGateway,
  ToolGatewayApprovalRequiredError as AttemptToolApprovalRequiredError,
  ToolGatewayCatalogIntegrityError as AttemptToolCatalogIntegrityError,
  ToolGatewayCatalogStaleError as AttemptToolCatalogStaleError,
  ToolGatewayCatalogTooLargeError as AttemptToolCatalogTooLargeError,
  ToolGatewayInputValidationError as AttemptToolInputValidationError,
  ToolGatewayOutputValidationError as AttemptToolOutputValidationError,
  ToolGatewayPathCollisionError as AttemptToolPathCollisionError,
  ToolGatewayToolNotFoundError as AttemptToolNotFoundError,
  digestCanonicalJson,
  digestToolGatewayDefinition,
  prepareToolGatewayDefinitions,
  type PreparedToolGatewayCall,
  type ToolGatewayArgumentResolver,
  type ToolGatewayCallLifecycle,
  type ToolGatewayCatalogWarning,
  type ToolGatewayDefinition,
} from "@opengeni/tool-gateway";
import { CodemodeConnectionError, describeCodemodeConnectionFailure } from "./connection-failure";

import { siteHostWorkspacePath } from "@opengeni/contracts/site-session-http";
import { materializeCodemodeImages } from "./images";
import {
  codemodeRefusedBearerKey,
  isTerminalCodemodeBearerRefusal,
  type CodemodeRefusedBearerStore,
} from "./refused-bearers";

export type { AttemptToolCatalog, AttemptToolCatalogEntry } from "@opengeni/contracts";

export type AttemptToolScope = Pick<
  AttemptToolCatalogValue,
  "accountId" | "workspaceId" | "sessionId" | "turnId" | "attemptId" | "executionGeneration"
>;

export type AttemptToolExecutionContext = {
  operationId: string;
  caller: AttemptToolCaller;
  /** Trusted in-process SDK correlation; not operation identity or approval authority. */
  sourceCallId?: string;
  /** In-process transport metadata; never part of catalog identity or digest. */
  transportMeta?: Record<string, unknown> | null;
  signal?: AbortSignal;
};

export type AttemptToolDefinition = Omit<AttemptToolCatalogEntryValue, "codemodePath"> & {
  /** Optional human-readable path. Unsafe/colliding segments are normalized. */
  codemodePath?: readonly string[];
  /** In-process execution lifecycle shared by model MCP and Codemode. */
  lifecycle?: ToolGatewayCallLifecycle;
  /**
   * Reference names of tools a model call with these arguments makes
   * available, such as the tools a Skill declares. The runtime loads them
   * after the call's result, like a tool_search load. In-process only.
   */
  discloses?: (args: Record<string, unknown>) => Promise<readonly string[]>;
  execute: (
    args: Record<string, unknown>,
    context: AttemptToolExecutionContext,
  ) => Promise<AttemptToolResultValue> | AttemptToolResultValue;
};

export type AttemptToolAuthorization = (input: {
  call: AttemptToolCallValue;
  entry: AttemptToolCatalogEntryValue;
}) => Promise<void> | void;

export type CreateAttemptToolEnvironmentInput = {
  scope: AttemptToolScope;
  generation: number;
  /** Trusted host's accepted native permission set, never caller input. */
  firstPartyMcpPermissions?: AttemptToolCatalogValue["firstPartyMcpPermissions"];
  definitions: readonly AttemptToolDefinition[];
  createdAt?: Date;
  authorize?: AttemptToolAuthorization;
  /** Host-only approval projection for one exact model invocation. */
  confirmModelApproval?: (input: { modelName: string; subjectId: string }) => boolean;
  /** Trusted secret-reference resolution; runs after approval, before execution. */
  resolveArguments?: ToolGatewayArgumentResolver;
  /** Also receives the builder's warnings after they are logged, e.g. to tell the model. */
  onWarnings?: (warnings: readonly ToolGatewayCatalogWarning[]) => void;
};

export type ModelAttemptToolCall = {
  operationId?: string;
  /** Exact SDK call id supplied by the host, never inferred from arguments or metadata. */
  sourceCallId?: string;
  modelName: string;
  arguments: Record<string, unknown>;
  subjectId: string;
  transportMeta?: Record<string, unknown> | null;
  signal?: AbortSignal;
  /** The identity advertised under `modelName`; a call bound to another tool is not found. */
  expectedIdentity?: AttemptToolIdentity;
};

export {
  AttemptToolCatalogStaleError,
  AttemptToolNotFoundError,
  AttemptToolApprovalRequiredError,
  AttemptToolCatalogIntegrityError,
  AttemptToolCatalogTooLargeError,
  AttemptToolInputValidationError,
  AttemptToolOutputValidationError,
  AttemptToolPathCollisionError,
};

export class CodemodeTransportError extends Error {
  readonly code = "codemode_transport_error";
  readonly remoteCode: string | null;
  readonly retryable: boolean | null;
  readonly outcomeUnknown: boolean | null;
  readonly details: Readonly<Record<string, unknown>> | null;

  constructor(
    message: string,
    readonly status: number | null = null,
    options: {
      code?: string;
      retryable?: boolean;
      outcomeUnknown?: boolean;
      details?: Readonly<Record<string, unknown>>;
    } = {},
  ) {
    super(message);
    this.name = "CodemodeTransportError";
    this.remoteCode = options.code ?? null;
    this.retryable = options.retryable ?? null;
    this.outcomeUnknown = options.outcomeUnknown ?? null;
    this.details = options.details ?? null;
  }
}

export class CodemodeOperationError extends Error {
  constructor(
    readonly operation: CodemodeOperationValue,
    readonly code: string,
  ) {
    super(operation.errorMessage ?? `Codemode operation ${operation.state}`);
    this.name = "CodemodeOperationError";
    // Preserve the public operation property without dumping protected arguments into error logs.
    Object.defineProperty(this, "operation", { value: operation, enumerable: false });
  }
}

/** Compact receipt: payloads remain in the protected operation journal. */
export class CodemodeApprovalPendingError extends Error {
  readonly code = "codemode_approval_pending";
  readonly state = "waiting_for_approval";
  constructor(
    readonly operationId: string,
    readonly approvalRequestId: string | undefined,
  ) {
    super(
      `Operation ${operationId} is waiting for approval. After review, read or resume this handle; do not submit its arguments again.`,
    );
    this.name = "CodemodeApprovalPendingError";
  }
}

export type CodemodeTokenProvider = string | (() => string | Promise<string>);

export type CodemodeClientOptions = {
  /** `/v1/workspaces/:workspaceId/codemode` base URL. */
  baseUrl: string;
  token: CodemodeTokenProvider;
  fetch?: typeof globalThis.fetch;
  pollIntervalMs?: number;
  timeoutMs?: number;
  /** Remembers permanently refused bearers across processes (command-line
   * clients start one process per call). In-process memory always applies. */
  refusedBearers?: CodemodeRefusedBearerStore;
};

export type CodemodeCallOptions = {
  operationId?: string;
  /** Optional public entry pin, checked again after a pre-submission stale refresh. */
  expectedDefinitionDigest?: string;
  /** Stops client observation only; it never cancels an already-created server operation. */
  signal?: AbortSignal;
  timeoutMs?: number;
};

export type CodemodeToolFunction = (
  argumentsValue?: Record<string, unknown>,
  options?: CodemodeCallOptions,
) => Promise<unknown>;

export type CodemodeToolResult = AttemptToolResultValue;

export class CodemodeToolCallError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(readonly result: AttemptToolResultValue) {
    const error = structuredToolError(result);
    super(error.message);
    this.name = "CodemodeToolCallError";
    this.code = error.code;
    this.retryable = error.retryable;
  }
}

export class CodemodeToolContractError extends Error {
  readonly code = "invalid_tool_result";

  constructor(message: string) {
    super(message);
    this.name = "CodemodeToolContractError";
  }
}

export interface CodemodeTools {
  [key: string]: CodemodeTools | CodemodeToolFunction;
}

/** The API's refusal for a bearer whose agent attempt has ended. It never
 * becomes valid again; only a different (renewed) bearer can succeed. */
export const CODEMODE_CALLER_STALE_CODE = "agent_attempt_caller_stale";

/** True when the attempt bearer used for this request was refused permanently. */
export function isCodemodeCallerStaleError(error: unknown): error is CodemodeTransportError {
  return error instanceof CodemodeTransportError && error.remoteCode === CODEMODE_CALLER_STALE_CODE;
}

/** Bearers the API refused permanently (401, or a stale caller), per API base,
 * shared by every client in this process: a program that builds a fresh client
 * per retry must not reach the API with a dead bearer either. Only digests are
 * kept, never bearer bytes. */
const staleCallerRefusals = new Map<string, CodemodeTransportError>();
const STALE_CALLER_REFUSALS_RETAINED = 64;

/** Persistent, idempotent client for one exact sandbox attempt bearer. */
export class CodemodeClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;
  private catalogSnapshot: AttemptToolCatalogValue | null = null;

  constructor(private readonly options: CodemodeClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/u, "");
    if (!/^https?:\/\//u.test(this.baseUrl)) {
      throw new Error("Codemode baseUrl must be an absolute HTTP(S) URL");
    }
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.pollIntervalMs = boundedPositiveInteger(options.pollIntervalMs ?? 500, 50, 30_000);
    this.timeoutMs = boundedPositiveInteger(options.timeoutMs ?? 10 * 60_000, 1_000, 60 * 60_000);
  }

  async catalog(
    options: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<AttemptToolCatalogValue> {
    if (this.catalogSnapshot && !options.refresh) return this.catalogSnapshot;
    const response = await retryCatalogNotReady(options.signal, () =>
      this.request("/catalog", {
        method: "GET",
        ...(options.signal ? { signal: options.signal } : {}),
      }),
    );
    const catalog = parseVerifiedAttemptToolCatalog(
      await responseJson(response, this.baseUrl, options.signal),
    );
    this.catalogSnapshot = catalog;
    return catalog;
  }

  async tools(options: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<CodemodeTools> {
    return compileCodemodeTools(await this.catalog(options), this);
  }

  async call(
    identity: AttemptToolIdentity,
    argumentsValue: Record<string, unknown> = {},
    options: CodemodeCallOptions = {},
  ): Promise<AttemptToolResultValue> {
    return (
      await this.callResolved(
        (catalog) =>
          catalog.entries.find(
            (entry) =>
              entry.identity.serverId === identity.serverId &&
              entry.identity.toolName === identity.toolName,
          ) ?? null,
        argumentsValue,
        options,
      )
    ).result;
  }

  private async callResolved(
    resolveEntry: (catalog: AttemptToolCatalogValue) => AttemptToolCatalogEntryValue | null,
    argumentsValue: Record<string, unknown>,
    options: CodemodeCallOptions,
  ): Promise<{ result: AttemptToolResultValue; entry: AttemptToolCatalogEntryValue }> {
    let catalog = await this.catalog(options.signal ? { signal: options.signal } : {});
    let entry = resolveEntry(catalog);
    if (!entry) throw new AttemptToolNotFoundError();
    const assertDefinition = () => {
      if (
        options.expectedDefinitionDigest !== undefined &&
        options.expectedDefinitionDigest !== digestToolGatewayDefinition(catalog, entry!)
      )
        throw new CodemodeTransportError("The tool definition changed before execution", 409, {
          code: "tool_definition_stale",
          retryable: true,
          outcomeUnknown: false,
        });
    };
    assertDefinition();
    const operationId = options.operationId ?? randomUUID();
    const deadline =
      Date.now() + boundedPositiveInteger(options.timeoutMs ?? this.timeoutMs, 1_000, 60 * 60_000);
    let submitted = false;
    let staleRefreshAttempted = false;
    let operation: CodemodeOperationValue | null = null;
    let nextNotifyAt = 0;
    while (true) {
      throwIfAborted(options.signal);
      if (Date.now() >= deadline) {
        throw new CodemodeTransportError(
          `Codemode operation ${operationId} did not settle before the client deadline`,
        );
      }
      const shouldNotify =
        !submitted ||
        ((operation?.state === "queued" || operation?.state === "running") &&
          Date.now() >= nextNotifyAt);
      if (shouldNotify) {
        submitted = true;
        nextNotifyAt = Date.now() + 2_000;
        try {
          operation = await this.submit(
            operationId,
            catalog.digest,
            entry.identity,
            argumentsValue,
            options.signal,
          );
        } catch (error) {
          if (
            operation === null &&
            !staleRefreshAttempted &&
            error instanceof CodemodeTransportError &&
            error.outcomeUnknown !== true &&
            error.retryable !== false &&
            error.remoteCode === "codemode_catalog_stale"
          ) {
            staleRefreshAttempted = true;
            catalog = await this.catalog({
              refresh: true,
              ...(options.signal ? { signal: options.signal } : {}),
            });
            entry = resolveEntry(catalog);
            if (!entry) throw new AttemptToolNotFoundError();
            assertDefinition();
            submitted = false;
            nextNotifyAt = 0;
            continue;
          }
          if (options.signal?.aborted) throw error;
          if (operation === null && !canReconcileCodemodeSubmission(error)) throw error;
          // The POST may have committed before its response was lost, or an
          // already-bound operation may have settled while a later wake
          // notification failed deterministically. The caller-owned id is the
          // recovery handle: read and re-prove the exact binding before
          // deciding that another side effect is necessary.
          let recovered: CodemodeOperationValue;
          try {
            recovered = await this.read(operationId, options.signal);
          } catch (recoveryError) {
            if (options.signal?.aborted) throw recoveryError;
            throw new CodemodeTransportError(
              `Codemode operation ${operationId} could not be reconciled after its submission response failed${
                recoveryError instanceof CodemodeConnectionError
                  ? `. ${recoveryError.message} ${submittedCallHint(operationId)}`
                  : ""
              }`,
              null,
              {
                code: "codemode_operation_recovery_unavailable",
                retryable: true,
                outcomeUnknown: true,
                details: { operationId },
              },
            );
          }
          assertRecoveredCodemodeOperation(recovered, {
            operationId,
            catalog,
            identity: entry.identity,
            arguments: argumentsValue,
          });
          operation = recovered;
        }
      } else {
        try {
          operation = await this.read(operationId, options.signal);
        } catch (error) {
          // The call is already submitted: say so, with its handle, so the
          // reader checks it instead of calling again with a new operation.
          if (!(error instanceof CodemodeConnectionError)) throw error;
          throw new CodemodeConnectionError(
            `${error.message} ${submittedCallHint(operationId)}`,
            error.networkCode,
            { cause: error.cause },
          );
        }
      }
      if (operation.state === "waiting_for_approval") {
        throw new CodemodeApprovalPendingError(operation.operationId, operation.approvalRequestId);
      }
      if (operation.state === "completed") {
        return { result: AttemptToolResult.parse(operation.result), entry };
      }
      if (["failed", "outcome_unknown", "cancelled"].includes(operation.state)) {
        throw new CodemodeOperationError(
          operation,
          operation.errorCode ?? `codemode_${operation.state}`,
        );
      }
      await abortableDelay(this.pollIntervalMs, options.signal);
    }
  }

  /** Resolve and call one exact generated namespace path without parsing a wire name. */
  async callPath(
    path: readonly string[],
    argumentsValue: Record<string, unknown> = {},
    options: CodemodeCallOptions = {},
  ): Promise<AttemptToolResultValue> {
    if (path.length < 2 || path.some((segment) => segment.length === 0)) {
      throw new AttemptToolNotFoundError();
    }
    return (
      await this.callResolved(
        (catalog) => catalogEntryForPath(catalog, path),
        argumentsValue,
        options,
      )
    ).result;
  }

  /** Return structured content, or a local-image wrapper for typed multimodal results. */
  async callPathValue(
    path: readonly string[],
    argumentsValue: Record<string, unknown> = {},
    options: CodemodeCallOptions = {},
  ): Promise<unknown> {
    if (path.length < 2 || path.some((segment) => segment.length === 0)) {
      throw new AttemptToolNotFoundError();
    }
    const { result, entry } = await this.callResolved(
      (catalog) => catalogEntryForPath(catalog, path),
      argumentsValue,
      options,
    );
    if (!entry.outputSchema) return result;
    if (result.isError) throw new CodemodeToolCallError(result);
    if (!result.structuredContent) {
      throw new CodemodeToolContractError(
        `Codemode tool ${path.join(".")} declared outputSchema but returned no structured content`,
      );
    }
    if (!result.content.some((content) => content.type === "image")) {
      return result.structuredContent;
    }
    const images = await materializeCodemodeImages(result);
    return {
      structuredContent: result.structuredContent,
      images,
      otherContent: result.content.filter((content) => content.type !== "image"),
    };
  }

  private async submit(
    operationId: string,
    catalogDigest: string,
    identity: AttemptToolIdentity,
    argumentsValue: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<CodemodeOperationValue> {
    // Submission is idempotent by the caller-owned operation id: identical
    // bytes replay the same journal row, so a known-outcome transient server
    // failure (for example a database contention 503) is resubmitted as is.
    return await retryTransientCodemodeRequest(signal, async () => {
      const response = await this.request("/calls", {
        method: "POST",
        ...(signal ? { signal } : {}),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operationId,
          catalogDigest,
          identity,
          arguments: argumentsValue,
          durableApproval: true,
        }),
      });
      return CodemodeCallSubmission.parse(await responseJson(response, this.baseUrl, signal))
        .operation;
    });
  }

  /** Observe a durable handle using the current attempt, without resubmitting its payload. */
  async status(operationId: string, signal?: AbortSignal) {
    const operation = await this.read(operationId, signal);
    return {
      operationId: operation.operationId,
      state: operation.state,
      approvalRequestId: operation.approvalRequestId,
      result: operation.result,
      errorCode: operation.errorCode,
      errorMessage: operation.errorMessage,
    };
  }

  /** Observe continuation after review. Human approval wakes the worker; this never grants permission. */
  async resume(
    operationId: string,
    options: Omit<CodemodeCallOptions, "operationId"> = {},
  ): Promise<AttemptToolResultValue> {
    const deadline =
      Date.now() + boundedPositiveInteger(options.timeoutMs ?? this.timeoutMs, 1_000, 60 * 60_000);
    while (true) {
      throwIfAborted(options.signal);
      const operation = await this.read(operationId, options.signal);
      if (operation.state === "waiting_for_approval")
        throw new CodemodeApprovalPendingError(operation.operationId, operation.approvalRequestId);
      if (operation.state === "completed") return AttemptToolResult.parse(operation.result);
      if (["failed", "outcome_unknown", "cancelled"].includes(operation.state))
        throw new CodemodeOperationError(
          operation,
          operation.errorCode ?? `codemode_${operation.state}`,
        );
      if (Date.now() >= deadline)
        throw new CodemodeTransportError(
          `Codemode operation ${operationId} did not settle before the client deadline`,
        );
      await abortableDelay(this.pollIntervalMs, options.signal);
    }
  }

  private async read(operationId: string, signal?: AbortSignal): Promise<CodemodeOperationValue> {
    return await retryTransientCodemodeRequest(signal, async () => {
      const response = await this.request(`/calls/${operationId}`, {
        method: "GET",
        ...(signal ? { signal } : {}),
      });
      return CodemodeOperation.parse(await responseJson(response, this.baseUrl, signal));
    });
  }

  /** The agent's own SDK requests through the Codemode SDK proxy (and the
   * transport a local Site preview forwards through). The attempt bearer never
   * enters a page. Validate tenant routing here; ordinary API handlers
   * authorize the operation under the existing agent proxy permission ceiling.
   * Requests marked as Site frames are held to the Site operation allowlist
   * by the preview handler and again by the API. */
  async sessionRequest(path: string, init: RequestInit): Promise<Response> {
    siteHostWorkspacePath(path, "site-host");
    return this.request(`/sdk${path}`, init, false);
  }

  private async request(path: string, init: RequestInit, throwOnError = true): Promise<Response> {
    const token =
      typeof this.options.token === "function" ? await this.options.token() : this.options.token;
    // A bearer refused for good never becomes valid again: fail locally with
    // the same refusal. A renewed bearer (the attempt's own token file
    // rewritten before expiry) has another digest and is sent normally. A
    // later attempt writes a different file, never this process's.
    const refusalKey = codemodeRefusedBearerKey(this.baseUrl, token);
    let refused = staleCallerRefusals.get(refusalKey);
    if (!refused && this.options.refusedBearers) {
      const remembered = await this.options.refusedBearers.read(refusalKey);
      if (remembered) {
        refused = new CodemodeTransportError(remembered.message, remembered.status, {
          ...(remembered.code ? { code: remembered.code } : {}),
          retryable: false,
          outcomeUnknown: false,
        });
        rememberRefusedBearer(refusalKey, refused);
      }
    }
    if (refused) {
      throw new CodemodeTransportError(refused.message, refused.status, {
        ...(refused.remoteCode ? { code: refused.remoteCode } : {}),
        retryable: false,
        outcomeUnknown: false,
        ...(refused.details ? { details: refused.details } : {}),
      });
    }
    const url = `${this.baseUrl}${path}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        ...init,
        headers: {
          ...Object.fromEntries(new Headers(init.headers).entries()),
          authorization: `Bearer ${token}`,
          "x-opengeni-codemode-capabilities": "durable-approval-v1",
        },
      });
    } catch (error) {
      // A caller's abort keeps its own reason, whatever code it carries.
      if (init.signal?.aborted) throw error;
      // "fetch failed" hides why the box cannot reach Opengeni; name the
      // reason (DNS, clock, refused connection) and keep the original as
      // the cause. Unknown reasons keep the transport's own error.
      const failure = describeCodemodeConnectionFailure(error, url);
      if (!failure) throw error;
      throw new CodemodeConnectionError(failure.message, failure.networkCode, { cause: error });
    }
    if (!response.ok && throwOnError) {
      let message = `Codemode request failed with HTTP ${response.status}`;
      let errorOptions: {
        code?: string;
        retryable?: boolean;
        outcomeUnknown?: boolean;
        details?: Readonly<Record<string, unknown>>;
      } = {};
      try {
        const error = parseCodemodeApiError(await response.json());
        if (error?.message) message = error.message;
        if (error) {
          errorOptions = {
            ...(error.code ? { code: error.code } : {}),
            ...(error.retryable === undefined ? {} : { retryable: error.retryable }),
            ...(error.outcomeUnknown === undefined ? {} : { outcomeUnknown: error.outcomeUnknown }),
            ...(error.details ? { details: error.details } : {}),
          };
        }
      } catch {
        // The status is sufficient; never echo an unbounded provider body.
      }
      const error = new CodemodeTransportError(message, response.status, errorOptions);
      if (isTerminalCodemodeBearerRefusal(response.status, error.remoteCode)) {
        rememberRefusedBearer(refusalKey, error);
        await this.options.refusedBearers?.record(refusalKey, {
          status: response.status,
          ...(error.remoteCode ? { code: error.remoteCode } : {}),
          message: error.message,
        });
        // The bearer's attempt ended: nothing it could ask for is current.
        this.catalogSnapshot = null;
      }
      throw error;
    }
    return response;
  }
}

function rememberRefusedBearer(key: string, error: CodemodeTransportError): void {
  staleCallerRefusals.set(key, error);
  if (staleCallerRefusals.size > STALE_CALLER_REFUSALS_RETAINED) {
    staleCallerRefusals.delete(staleCallerRefusals.keys().next().value!);
  }
}

function canReconcileCodemodeSubmission(error: unknown): boolean {
  return !(error instanceof CodemodeTransportError) || error.outcomeUnknown === true;
}

function assertRecoveredCodemodeOperation(
  operation: CodemodeOperationValue,
  expected: {
    operationId: string;
    catalog: AttemptToolCatalogValue;
    identity: AttemptToolIdentity;
    arguments: Record<string, unknown>;
  },
): void {
  const matches =
    operation.operationId === expected.operationId &&
    operation.accountId === expected.catalog.accountId &&
    operation.workspaceId === expected.catalog.workspaceId &&
    operation.sessionId === expected.catalog.sessionId &&
    operation.turnId === expected.catalog.turnId &&
    operation.attemptId === expected.catalog.attemptId &&
    operation.executionGeneration === expected.catalog.executionGeneration &&
    operation.catalogDigest === expected.catalog.digest &&
    operation.identity.serverId === expected.identity.serverId &&
    operation.identity.toolName === expected.identity.toolName &&
    digestCanonicalJson(operation.arguments) === digestCanonicalJson(expected.arguments);
  if (matches) return;
  throw new CodemodeTransportError(
    "Codemode operation id is already bound to a different request",
    409,
    {
      code: "codemode_operation_conflict",
      retryable: false,
      outcomeUnknown: false,
    },
  );
}

export function compileCodemodeTools(
  catalog: AttemptToolCatalogValue,
  client: CodemodeClient,
): CodemodeTools {
  const verified = parseVerifiedAttemptToolCatalog(catalog);
  const root: CodemodeTools = Object.create(null) as CodemodeTools;
  entries: for (const entry of verified.entries) {
    // Catalogs built by the gateway never overlap. Should one still do, keep
    // the first tool at a path: never replace it or the namespace beneath it
    // with another tool, and never fail every other tool over one.
    let probe: CodemodeTools | CodemodeToolFunction | undefined = root;
    for (const segment of entry.codemodePath) {
      if (typeof probe === "function") continue entries;
      probe = probe[segment];
      if (probe === undefined) break;
    }
    if (probe !== undefined) continue;
    let cursor = root;
    for (const segment of entry.codemodePath.slice(0, -1)) {
      let existing = cursor[segment] as CodemodeTools | undefined;
      if (!existing) {
        existing = Object.create(null) as CodemodeTools;
        cursor[segment] = existing;
      }
      cursor = existing;
    }
    const leaf = entry.codemodePath.at(-1)!;
    const invoke: CodemodeToolFunction = async (args = {}, options = {}) =>
      await client.callPathValue(entry.codemodePath, args, options);
    Object.defineProperty(invoke, "entry", { value: entry, enumerable: false });
    cursor[leaf] = invoke;
  }
  return root;
}

export class AttemptToolEnvironment {
  constructor(
    readonly catalog: AttemptToolCatalogValue,
    private readonly gateway: ToolGateway,
  ) {}

  async call(
    input: AttemptToolCallValue,
    context: {
      transportMeta?: Record<string, unknown> | null;
      signal?: AbortSignal;
    } = {},
  ): Promise<AttemptToolResultValue> {
    return await (await this.prepareCall(input, context)).execute();
  }

  async prepareCall(
    input: AttemptToolCallValue,
    context: {
      transportMeta?: Record<string, unknown> | null;
      signal?: AbortSignal;
    } = {},
  ): Promise<PreparedToolGatewayCall> {
    const call = AttemptToolCall.parse(input);
    return await this.gateway.prepareCall(call, context);
  }

  effectDigest(identity: AttemptToolIdentity): string {
    return this.gateway.effectDigest(identity);
  }

  async callModel(input: ModelAttemptToolCall): Promise<AttemptToolResultValue> {
    return await this.gateway.callModel(input);
  }

  /** The checked, possibly repaired arguments `callModel` would run with; throws its rejection. */
  admitModelArguments(
    input: Pick<ModelAttemptToolCall, "modelName" | "arguments" | "expectedIdentity">,
  ): Record<string, unknown> {
    return this.gateway.admitModelArguments(input);
  }
}

export function createAttemptToolEnvironment(
  input: CreateAttemptToolEnvironmentInput,
): AttemptToolEnvironment {
  const createdAt = (input.createdAt ?? new Date()).toISOString();
  const prepared = prepareToolGatewayDefinitions(
    input.definitions.map(
      (definition): ToolGatewayDefinition => ({
        ...definition,
        execute: async (argumentsValue, context) =>
          await definition.execute(argumentsValue, {
            ...context,
            caller: AttemptToolCaller.parse(context.caller),
          }),
      }),
    ),
    {
      onWarnings: (warnings) => {
        console.warn("[codemode] attempt tool catalog built without some tools as listed", {
          event: "tool_catalog_degraded",
          workspaceId: input.scope.workspaceId,
          sessionId: input.scope.sessionId,
          turnId: input.scope.turnId,
          attemptId: input.scope.attemptId,
          count: warnings.length,
          warnings: warnings.slice(0, 32),
        });
        try {
          input.onWarnings?.(warnings);
        } catch {
          // Reporting must never fail the catalog build.
        }
      },
    },
  );
  const unsigned = {
    version: ATTEMPT_TOOL_CATALOG_VERSION,
    ...input.scope,
    generation: input.generation,
    createdAt,
    ...(input.firstPartyMcpPermissions !== undefined
      ? { firstPartyMcpPermissions: [...input.firstPartyMcpPermissions] }
      : {}),
    entries: [...prepared.entries],
  };
  const catalog = immutableVerifiedCatalog(unsigned);
  return new AttemptToolEnvironment(
    catalog,
    prepared.create({
      catalogDigest: catalog.digest,
      requireApproval: (entry, caller) => caller.kind === "codemode" && entry.approval === "human",
      ...(input.confirmModelApproval
        ? {
            confirmModelApproval: ({ entry, subjectId }) =>
              input.confirmModelApproval!({
                modelName: entry.modelName,
                subjectId,
              }),
          }
        : {}),
      ...(input.authorize
        ? {
            authorize: async ({ call, entry }) =>
              await input.authorize!({
                call: AttemptToolCall.parse(call),
                entry,
              }),
          }
        : {}),
      ...(input.resolveArguments ? { resolveArguments: input.resolveArguments } : {}),
    }),
  );
}

export function digestAttemptToolCatalog(catalog: Omit<AttemptToolCatalogValue, "digest">): string {
  const { createdAt: _createdAt, ...authoritative } = catalog;
  return digestCanonicalJson(authoritative);
}

export function digestCodemodeOperationRequest(
  input: Pick<AttemptToolCallValue, "catalogDigest" | "identity" | "arguments" | "caller">,
): string {
  return digestCanonicalJson(input);
}

export function codemodeDispatchSubject(workspaceId: string, attemptId: string): string {
  if (!UUID_PATTERN.test(workspaceId) || !UUID_PATTERN.test(attemptId)) {
    throw new Error("Codemode dispatch subject requires UUID workspace and attempt ids");
  }
  return `codemode.${workspaceId}.${attemptId}.dispatch`;
}

export function encodeCodemodeDispatchRequest(input: CodemodeDispatchRequestValue): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(CodemodeDispatchRequest.parse(input)));
}

export function decodeCodemodeDispatchRequest(input: Uint8Array): CodemodeDispatchRequestValue {
  return CodemodeDispatchRequest.parse(JSON.parse(new TextDecoder().decode(input)));
}

export function encodeCodemodeDispatchAck(input: CodemodeDispatchAckValue): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(CodemodeDispatchAck.parse(input)));
}

export function decodeCodemodeDispatchAck(input: Uint8Array): CodemodeDispatchAckValue {
  return CodemodeDispatchAck.parse(JSON.parse(new TextDecoder().decode(input)));
}

export function parseVerifiedAttemptToolCatalog(input: unknown): AttemptToolCatalogValue {
  return verifyAttemptToolCatalog(input).catalog;
}

// Only snapshots constructed here enter this identity cache. A digest supplied
// by a caller, a frozen object, or a JSON copy is not evidence of verification.
// Weak keys retain no catalog beyond the lifetime of its ordinary consumers.
const immutableCatalogVerifications = new WeakMap<
  object,
  { catalog: AttemptToolCatalogValue; byteLength: number }
>();

function immutableVerifiedCatalog(
  input: Omit<AttemptToolCatalogValue, "digest">,
): AttemptToolCatalogValue {
  // A runtime caller can supply an extra scope property despite the TS type.
  // The old construction rejected a supplied digest rather than re-signing it.
  if ("digest" in input && input.digest !== undefined) {
    throw new AttemptToolCatalogIntegrityError();
  }
  // JSON-schema records can retain caller-owned nested values after parsing.
  // Detach before freezing so neither side can mutate the other's snapshot.
  // This is the internal constructor, not a verifier of an externally supplied
  // digest. Validate the complete shape first, then hash the detached snapshot
  // once. Public/durable inputs still take verifyAttemptToolCatalog's full check.
  const catalog = AttemptToolCatalog.parse({
    ...structuredClone(input),
    digest: "0".repeat(64),
  });
  const { digest: _placeholder, ...unsigned } = catalog;
  catalog.digest = digestAttemptToolCatalog(unsigned);
  const verified = { catalog, byteLength: assertCatalogSize(catalog) };
  if (isPlainCatalogValue(verified.catalog)) {
    freezeCatalogValue(verified.catalog);
    immutableCatalogVerifications.set(verified.catalog, verified);
  }
  return verified.catalog;
}

function isPlainCatalogValue(value: unknown): boolean {
  if (value === null || typeof value !== "object") return true;
  // Freezing Date/Map/etc. does not freeze their internal mutable state.
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return false;
  for (const child of Object.values(value)) {
    if (!isPlainCatalogValue(child)) return false;
  }
  return true;
}

function freezeCatalogValue(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const child of Object.values(value)) freezeCatalogValue(child);
  Object.freeze(value);
}

/** Verifies a catalog and also reports its serialized UTF-8 size. */
export function verifyAttemptToolCatalog(input: unknown): {
  catalog: AttemptToolCatalogValue;
  byteLength: number;
} {
  if (input !== null && typeof input === "object") {
    const verified = immutableCatalogVerifications.get(input);
    if (verified) return { ...verified };
  }
  const catalog = AttemptToolCatalog.parse(input);
  const byteLength = assertCatalogSize(catalog);
  const { digest, ...unsigned } = catalog;
  if (digestAttemptToolCatalog(unsigned) !== digest) {
    throw new AttemptToolCatalogIntegrityError();
  }
  return { catalog, byteLength };
}

function assertCatalogSize(catalog: AttemptToolCatalogValue): number {
  const byteLength = Buffer.byteLength(JSON.stringify(catalog), "utf8");
  if (byteLength > ATTEMPT_TOOL_CATALOG_MAX_BYTES) {
    throw new AttemptToolCatalogTooLargeError();
  }
  return byteLength;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function boundedPositiveInteger(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) return minimum;
  return Math.max(minimum, Math.min(maximum, Math.floor(value)));
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
}

function structuredToolError(result: AttemptToolResultValue): {
  code: string;
  message: string;
  retryable: boolean;
} {
  const structured = result.structuredContent as
    | { error?: { code?: unknown; message?: unknown; retryable?: unknown } }
    | undefined;
  const error = structured?.error;
  return {
    code: typeof error?.code === "string" ? error.code : "tool_error",
    message: typeof error?.message === "string" ? error.message : "Codemode tool failed",
    retryable: error?.retryable === true,
  };
}

function catalogEntryForPath(
  catalog: AttemptToolCatalogValue,
  path: readonly string[],
): AttemptToolCatalogEntryValue | null {
  // A two-part path may name the tool by its own published name
  // (`tools.mail["send-message"]`); a plain name is never a path.
  const resolved = resolveCatalogTool(catalog, path.join("."), { allowPlainName: false });
  return "entry" in resolved ? resolved.entry : null;
}

function parseCodemodeApiError(input: unknown): {
  message?: string;
  code?: string;
  retryable?: boolean;
  outcomeUnknown?: boolean;
  details?: Readonly<Record<string, unknown>>;
} | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const root = input as Record<string, unknown>;
  const nested =
    root.error && typeof root.error === "object" && !Array.isArray(root.error)
      ? (root.error as Record<string, unknown>)
      : root;
  const details =
    nested.details && typeof nested.details === "object" && !Array.isArray(nested.details)
      ? (nested.details as Readonly<Record<string, unknown>>)
      : undefined;
  const detailCode = details?.code;
  const code =
    typeof detailCode === "string" && /^[a-z0-9_]{1,128}$/u.test(detailCode)
      ? detailCode
      : undefined;
  const message = typeof nested.message === "string" ? nested.message : undefined;
  const retryable = typeof nested.retryable === "boolean" ? nested.retryable : undefined;
  const outcomeUnknown =
    typeof nested.outcomeUnknown === "boolean" ? nested.outcomeUnknown : undefined;
  return message || code || retryable !== undefined || outcomeUnknown !== undefined || details
    ? {
        ...(message ? { message } : {}),
        ...(code ? { code } : {}),
        ...(retryable === undefined ? {} : { retryable }),
        ...(outcomeUnknown === undefined ? {} : { outcomeUnknown }),
        ...(details ? { details } : {}),
      }
    : null;
}

/** Where to look before calling again once a call may already have run. */
function submittedCallHint(operationId: string): string {
  return `The call may have run; check it with \`ogtool read ${operationId}\` before calling again.`;
}

/** Read a JSON body; a connection lost mid-body names its cause like a failed request. */
async function responseJson(
  response: Response,
  baseUrl: string,
  signal?: AbortSignal,
): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    // A caller's abort keeps its own reason, whatever code it carries.
    if (signal?.aborted) throw error;
    const failure = describeCodemodeConnectionFailure(error, response.url || baseUrl);
    if (!failure) throw error;
    throw new CodemodeConnectionError(failure.message, failure.networkCode, { cause: error });
  }
}

const CODEMODE_TRANSIENT_RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000] as const;

/** How long a client waits for an attempt catalog the worker has not stored yet. */
export const CODEMODE_CATALOG_NOT_READY_WAIT_MS = 30_000;

/**
 * A sandbox command can start before its attempt's tool catalog is stored
 * (sandbox tools no longer wait for remote tool lists). The API waits for the
 * catalog itself; an API that answers not-ready at once (an older one, or one
 * whose wait ran out) is asked again for a bounded time. A request is not
 * repeated when the last one took long enough (the API already waited) that
 * another would run past the deadline.
 */
async function retryCatalogNotReady<T>(
  signal: AbortSignal | undefined,
  request: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + CODEMODE_CATALOG_NOT_READY_WAIT_MS;
  for (let delayMs = 200; ; delayMs = Math.min(delayMs * 2, 1_000)) {
    const startedAt = Date.now();
    try {
      return await request();
    } catch (error) {
      const tookMs = Date.now() - startedAt;
      if (
        signal?.aborted ||
        !(error instanceof CodemodeTransportError) ||
        error.remoteCode !== "codemode_catalog_not_ready" ||
        error.retryable === false ||
        Date.now() + delayMs + tookMs > deadline
      ) {
        throw error;
      }
      await abortableDelay(delayMs, signal);
    }
  }
}

/** A server-declared transient failure whose outcome is known: nothing was applied. */
export function isTransientCodemodeTransportError(error: unknown): boolean {
  return (
    error instanceof CodemodeTransportError &&
    error.status !== null &&
    error.status >= 500 &&
    error.retryable === true &&
    error.outcomeUnknown !== true
  );
}

/** Bounded retry for idempotent journal requests (submit by operation id, read). */
async function retryTransientCodemodeRequest<T>(
  signal: AbortSignal | undefined,
  request: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await request();
    } catch (error) {
      const delayMs = CODEMODE_TRANSIENT_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined || signal?.aborted || !isTransientCodemodeTransportError(error)) {
        throw error;
      }
      await abortableDelay(delayMs + Math.floor(Math.random() * delayMs), signal);
    }
  }
}

async function abortableDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    return;
  }
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export * from "./environment";
export * from "./connection-failure";
export * from "./interaction";
export * from "./images";
export * from "./refused-bearers";
export * from "./artifacts";
export * from "./structured";
export * from "./declarations";
export * from "./site";
export * from "./tool-reference";

export * from "./pagination";

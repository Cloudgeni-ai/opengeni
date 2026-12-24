import {
  type AttemptToolCatalog as AttemptToolCatalogValue,
  type AttemptToolCatalogEntry as AttemptToolCatalogEntryValue,
  type AttemptToolIdentity,
  AttemptToolResult,
  CODEMODE_IGNORED_ARGUMENTS_HEADER,
  type AttemptToolResult as AttemptToolResultValue,
  CodemodeCallSubmission,
  CodemodeOperation,
  type CodemodeOperation as CodemodeOperationValue,
} from "@opengeni/contracts";
import { siteHostWorkspacePath } from "@opengeni/contracts/site-session-http";
import {
  ToolGatewayToolNotFoundError as AttemptToolNotFoundError,
  digestCanonicalJson,
  digestToolGatewayDefinition,
} from "@opengeni/tool-gateway";
import { randomUUID } from "node:crypto";
import { parseVerifiedAttemptToolCatalog } from "./attempt-tool-catalog";
import { CodemodeConnectionError, describeCodemodeConnectionFailure } from "./connection-failure";
import {
  CodemodeApprovalPendingError,
  CodemodeOperationError,
  CodemodeToolCallError,
  CodemodeToolContractError,
  CodemodeTransportError,
} from "./errors";
import { materializeCodemodeImages } from "./images";
import {
  type CodemodeRefusedBearerStore,
  codemodeRefusedBearerKey,
  isTerminalCodemodeBearerRefusal,
} from "./refused-bearers";
import { resolveCatalogTool } from "./tool-reference";
import {
  abortableDelay,
  retryCatalogNotReady,
  retryTransientCodemodeRequest,
  throwIfAborted,
} from "./transient-retry";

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

export interface CodemodeTools {
  [key: string]: CodemodeTools | CodemodeToolFunction;
}

/** Bearers the API refused permanently (401, or a stale caller), per API base,
 * shared by every client in this process: a program that builds a fresh client
 * per retry must not reach the API with a dead bearer either. Only digests are
 * kept, never bearer bytes. */
const staleCallerRefusals = new Map<string, CodemodeTransportError>();

const STALE_CALLER_REFUSALS_RETAINED = 64;

/** The API's sentence about arguments a call's tool does not have. */
const ignoredArguments = new WeakMap<CodemodeOperationValue, string>();

function withIgnoredArguments(
  operation: CodemodeOperationValue,
  response: Response,
): CodemodeOperationValue {
  const header = response.headers.get(CODEMODE_IGNORED_ARGUMENTS_HEADER);
  if (header) {
    try {
      const note: unknown = JSON.parse(header);
      if (typeof note === "string") ignoredArguments.set(operation, note);
    } catch {
      // A warning never fails a call.
    }
  }
  return operation;
}

/** Printed to standard error, so a script's result and output stay the tool's own. */
function warnIgnoredArguments(operation: CodemodeOperationValue): void {
  const note = ignoredArguments.get(operation);
  if (note) console.warn(`[codemode] ${operation.identity.toolName}: ${note}`);
}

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
        warnIgnoredArguments(operation);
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
      return withIgnoredArguments(
        CodemodeCallSubmission.parse(await responseJson(response, this.baseUrl, signal)).operation,
        response,
      );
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
      if (operation.state === "completed") {
        warnIgnoredArguments(operation);
        return AttemptToolResult.parse(operation.result);
      }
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
      return withIgnoredArguments(
        CodemodeOperation.parse(await responseJson(response, this.baseUrl, signal)),
        response,
      );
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

function boundedPositiveInteger(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) return minimum;
  return Math.max(minimum, Math.min(maximum, Math.floor(value)));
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

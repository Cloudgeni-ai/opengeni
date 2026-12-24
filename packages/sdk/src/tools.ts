import type {
  ToolGatewayCallRequest,
  ToolGatewayCallResponse,
  ToolGatewayApprovalRequest,
  ToolGatewayApprovalResponse,
  ToolGatewayCatalog,
  ToolGatewayCatalogEntry,
  ToolGatewayDeclarationsResponse,
  ToolGatewayIdentity,
  ToolGatewayTarget,
  ToolGatewayResolvedTool,
  ToolGatewayInvokeRequest,
  ToolGatewayInvokeResponse,
  ToolGatewayTargetApprovalResponse,
  ToolGatewayManifestRequest,
  ToolGatewayManifestResponse,
  ToolGatewaySiteReadinessResponse,
} from "./types";
import { createKnownWorkspaceTools } from "./known-tools";
import { OpenGeniApiError } from "./errors";
import { createSharedCatalogLoader } from "./shared-catalog-loader";
import {
  OpenGeniToolCallError,
  OpenGeniToolReapprovalRequiredError,
  toolReadiness,
} from "./tool-readiness";

export type OpenGeniToolCallOptions = {
  operationId?: string;
  signal?: AbortSignal;
  refreshCatalog?: boolean;
  /** Server-issued, single-use capability returned by `$approve`. */
  approvalToken?: string;
  /** A schema-first precondition; absence on a cold call means current definition. */
  expectedDefinitionDigest?: string;
  /** External v1 approval capabilities must explicitly use the legacy adapter. */
  approvalBinding?: "catalog" | "target";
};

export type OpenGeniToolFunction<
  TArguments extends Record<string, unknown> = Record<string, unknown>,
  TResult = unknown,
> = (argumentsValue?: TArguments, options?: OpenGeniToolCallOptions) => Promise<TResult>;

export interface OpenGeniDynamicToolNamespace {
  readonly [key: string]: OpenGeniDynamicToolNode;
}

export type OpenGeniDynamicToolNode = OpenGeniDynamicToolNamespace & OpenGeniToolFunction;

/** Declaration-generation target for one exact workspace catalog. */
export interface OpenGeniGeneratedTools {}

export type OpenGeniWorkspaceTools<
  TCatalog extends Pick<
    ToolGatewayCatalog,
    "version" | "generation" | "digest" | "createdAt" | "entries"
  > = ToolGatewayCatalog,
> = OpenGeniGeneratedTools &
  OpenGeniDynamicToolNamespace & {
    readonly $targetProtocol?: 1;
    readonly $resolve: (
      target: ToolGatewayTarget,
      options?: {
        refresh?: boolean;
        signal?: AbortSignal;
        siteArtifactId?: string;
        siteVersionId?: string;
      },
    ) => Promise<ToolGatewayResolvedTool>;
    readonly $invoke: (
      request: ToolGatewayInvokeRequest,
      options?: { signal?: AbortSignal },
    ) => Promise<ToolGatewayInvokeResponse>;
    readonly $manifest: (
      request: ToolGatewayManifestRequest,
      options?: { signal?: AbortSignal },
    ) => Promise<ToolGatewayManifestResponse>;
    /**
     * What the current viewer can do with each of a Site's declared tools
     * before anything runs: `ready`, `confirm`, `choose_account`, `connect`,
     * `reconnect`, `grant`, `blocked`, `open_in_opengeni` or `unavailable`, with the
     * account it runs as. Advisory: every call is still checked in full. In
     * Site code the host supplies the Site; elsewhere pass `siteArtifactId`
     * and `siteVersionId`.
     */
    readonly $readiness: (
      targets: readonly ToolGatewayTarget[],
      options?: { signal?: AbortSignal; siteArtifactId?: string; siteVersionId?: string },
    ) => Promise<ToolGatewaySiteReadinessResponse>;
    readonly $approveTarget: (
      identity: ToolGatewayIdentity,
      argumentsValue?: Record<string, unknown>,
      options?: OpenGeniToolCallOptions,
    ) => Promise<ToolGatewayTargetApprovalResponse>;
    readonly $catalog: (options?: { refresh?: boolean; signal?: AbortSignal }) => Promise<TCatalog>;
    readonly $call: (
      identity: ToolGatewayIdentity,
      argumentsValue?: Record<string, unknown>,
      options?: OpenGeniToolCallOptions,
    ) => Promise<unknown>;
    readonly $approve: (
      identity: ToolGatewayIdentity,
      argumentsValue?: Record<string, unknown>,
      options?: {
        operationId?: string;
        signal?: AbortSignal;
        /**
         * The account value the person was shown: `accounts[serverId]` from
         * the `$catalog()` result. By default the one in the catalog this
         * client last loaded. If a different account is connected, nothing is
         * approved and `OpenGeniToolReapprovalRequiredError` is thrown.
         */
        account?: string | undefined;
      },
    ) => Promise<ToolGatewayApprovalResponse>;
    readonly $declarations: (options?: {
      signal?: AbortSignal;
    }) => Promise<ToolGatewayDeclarationsResponse>;
  };

export interface OpenGeniToolTransport {
  /** Explicit v1 compatibility. Never selected as a retry after an uncertain invoke. */
  readonly toolGatewayMode?: "catalog" | "target";
  requestJson<T>(
    method: string,
    path: string,
    body?: unknown,
    query?: Record<string, string>,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T>;
}

export interface OpenGeniToolsFacade {
  forWorkspace(workspaceId: string): OpenGeniWorkspaceTools;
}

export class OpenGeniToolsClient implements OpenGeniToolsFacade {
  constructor(private readonly transport: OpenGeniToolTransport) {}

  forWorkspace(workspaceId: string): OpenGeniWorkspaceTools {
    const normalizedWorkspaceId = requiredId(workspaceId, "workspaceId");
    if (this.transport.toolGatewayMode !== "catalog") {
      return createKnownWorkspaceTools(this.transport, normalizedWorkspaceId, () =>
        new OpenGeniToolsClient({
          toolGatewayMode: "catalog",
          requestJson: this.transport.requestJson.bind(this.transport),
        }).forWorkspace(normalizedWorkspaceId),
      );
    }
    const catalogPath = `/v1/workspaces/${encodeURIComponent(normalizedWorkspaceId)}/tools/catalog`;
    const catalogLoader = createSharedCatalogLoader<ToolGatewayCatalog>(
      async (_refresh, signal) =>
        await this.transport.requestJson<ToolGatewayCatalog>(
          "GET",
          catalogPath,
          undefined,
          { accounts: "1" },
          // Shared by every waiter: aborted only once all of them abort.
          { signal },
        ),
    );
    const approvalBindings = new Map<
      string,
      {
        operationId: string;
        catalogDigest: string;
        identity: ToolGatewayIdentity;
      }
    >();
    const catalog = async (
      options: { refresh?: boolean; signal?: AbortSignal } = {},
    ): Promise<ToolGatewayCatalog> =>
      await catalogLoader.load({
        ...(options.refresh ? { refresh: true } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    /** Reload after `staleDigest` was rejected, joining a sibling's newer load. */
    const catalogAfterStale = async (
      staleDigest: string,
      signal: AbortSignal | undefined,
    ): Promise<ToolGatewayCatalog> => await catalogLoader.reloadAfterStale(staleDigest, signal);
    const callResolvedIdentity = async (
      resolveIdentity: (current: ToolGatewayCatalog) => ToolGatewayIdentity,
      argumentsValue: Record<string, unknown>,
      options: OpenGeniToolCallOptions,
    ): Promise<unknown> => {
      if (options.approvalToken && !options.operationId) {
        throw new TypeError("operationId is required when using an approval token");
      }
      const operationId = options.operationId ?? crypto.randomUUID();
      const initial = await catalog({
        ...(options.refreshCatalog === undefined ? {} : { refresh: options.refreshCatalog }),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const invoke = async (current: ToolGatewayCatalog): Promise<unknown> => {
        const identity = resolveIdentity(current);
        const approvalBinding = options.approvalToken
          ? approvalBindings.get(options.approvalToken)
          : undefined;
        if (
          approvalBinding &&
          (approvalBinding.operationId !== operationId ||
            approvalBinding.catalogDigest !== current.digest ||
            !sameToolIdentity(approvalBinding.identity, identity))
        ) {
          throw new OpenGeniToolReapprovalRequiredError(
            operationId,
            approvalBinding.catalogDigest,
            current.digest,
            identity,
          );
        }
        const request: ToolGatewayCallRequest = {
          operationId,
          catalogDigest: current.digest,
          identity,
          arguments: argumentsValue,
          ...(options.approvalToken ? { approvalToken: options.approvalToken } : {}),
        };
        let response: ToolGatewayCallResponse;
        try {
          response = await this.transport.requestJson<ToolGatewayCallResponse>(
            "POST",
            `/v1/workspaces/${encodeURIComponent(normalizedWorkspaceId)}/tools/calls`,
            request,
            {},
            options.signal ? { signal: options.signal } : {},
          );
        } catch (error) {
          if (isCatalogStaleApiError(error)) catalogLoader.invalidate(current.digest);
          else if (options.approvalToken) approvalBindings.delete(options.approvalToken);
          throw error;
        }
        if (options.approvalToken) approvalBindings.delete(options.approvalToken);
        if (response.catalogDigest !== current.digest) {
          catalogLoader.invalidate(current.digest);
        }
        if (response.result.isError) throw new OpenGeniToolCallError(response.result);
        const entry = findCatalogEntry(current, identity);
        return entry?.outputSchema && response.result.structuredContent !== undefined
          ? response.result.structuredContent
          : response.result;
      };
      try {
        return await invoke(initial);
      } catch (error) {
        if (!isCatalogStaleApiError(error)) throw error;
      }
      const refreshed = await catalogAfterStale(initial.digest, options.signal);
      const refreshedIdentity = resolveIdentity(refreshed);
      if (options.approvalToken && refreshed.digest !== initial.digest) {
        throw new OpenGeniToolReapprovalRequiredError(
          operationId,
          initial.digest,
          refreshed.digest,
          refreshedIdentity,
        );
      }
      return await invoke(refreshed);
    };
    const callIdentity = async (
      identity: ToolGatewayIdentity,
      argumentsValue: Record<string, unknown> = {},
      options: OpenGeniToolCallOptions = {},
    ): Promise<unknown> =>
      await callResolvedIdentity(
        (current) => requireCatalogIdentity(current, identity),
        argumentsValue,
        options,
      );
    const approveIdentity = async (
      identity: ToolGatewayIdentity,
      argumentsValue: Record<string, unknown> = {},
      options: {
        operationId?: string;
        signal?: AbortSignal;
        account?: string | undefined;
      } = {},
    ): Promise<ToolGatewayApprovalResponse> => {
      const operationId = options.operationId ?? crypto.randomUUID();
      let account = options.account;
      const approve = async (current: ToolGatewayCatalog): Promise<ToolGatewayApprovalResponse> => {
        const request: ToolGatewayApprovalRequest = {
          operationId,
          catalogDigest: current.digest,
          identity: requireCatalogIdentity(current, identity),
          arguments: argumentsValue,
        };
        try {
          const response = await this.transport.requestJson<ToolGatewayApprovalResponse>(
            "POST",
            `/v1/workspaces/${encodeURIComponent(normalizedWorkspaceId)}/tools/approvals`,
            request,
            account === undefined ? {} : { account },
            options.signal ? { signal: options.signal } : {},
          );
          approvalBindings.set(response.approvalToken, {
            operationId: response.operationId,
            catalogDigest: response.catalogDigest,
            identity: response.identity,
          });
          return response;
        } catch (error) {
          if (isCatalogStaleApiError(error)) catalogLoader.invalidate(current.digest);
          throw error;
        }
      };
      const initial = await catalog(options.signal ? { signal: options.signal } : {});
      account ??= initial.accounts?.[identity.serverId];
      try {
        return await approve(initial);
      } catch (error) {
        if (!isCatalogStaleApiError(error)) throw error;
      }
      const refreshed = await catalogAfterStale(initial.digest, options.signal);
      // A removed tool has no account to ask about: say that it is gone.
      requireCatalogIdentity(refreshed, identity);
      // Approve again by itself only for the account the person was shown. A
      // server that never named one can't be checked, and works as before.
      if (account !== undefined && refreshed.accounts?.[identity.serverId] !== account)
        throw new OpenGeniToolReapprovalRequiredError(
          operationId,
          initial.digest,
          refreshed.digest,
          identity,
          "account_changed",
        );
      return await approve(refreshed);
    };
    const invokePath = async (
      path: readonly string[],
      argumentsValue: Record<string, unknown> = {},
      options: OpenGeniToolCallOptions = {},
    ): Promise<unknown> => {
      return await callResolvedIdentity(
        (current) => requireCatalogPath(current, path).identity,
        argumentsValue,
        options,
      );
    };
    const node = (path: readonly string[]): OpenGeniDynamicToolNode =>
      new Proxy(
        (async (argumentsValue = {}, options = {}) =>
          await invokePath(path, argumentsValue, options)) as OpenGeniDynamicToolNode,
        {
          get: (_target, property) => {
            // Dynamic namespaces must never become accidental Promise-like
            // values when passed through await/Promise.resolve.
            if (property === "then") return undefined;
            if (typeof property !== "string") return undefined;
            return node([...path, property]);
          },
        },
      );
    return new Proxy(Object.create(null) as OpenGeniWorkspaceTools, {
      get: (_target, property) => {
        if (property === "then") return undefined;
        if (property === "$catalog") return catalog;
        if (property === "$call") return callIdentity;
        if (property === "$approve") return approveIdentity;
        if (property === "$readiness")
          return toolReadiness(
            this.transport,
            `/v1/workspaces/${encodeURIComponent(normalizedWorkspaceId)}/tools`,
          );
        if (property === "$declarations") {
          return async (options: { signal?: AbortSignal } = {}) =>
            await this.transport.requestJson<ToolGatewayDeclarationsResponse>(
              "GET",
              `/v1/workspaces/${encodeURIComponent(normalizedWorkspaceId)}/tools/declarations`,
              undefined,
              {},
              options.signal ? { signal: options.signal } : {},
            );
        }
        if (typeof property !== "string") return undefined;
        return node([property]);
      },
    });
  }
}

function findCatalogEntry(
  catalog: ToolGatewayCatalog,
  identity: ToolGatewayIdentity,
): ToolGatewayCatalogEntry | undefined {
  return catalog.entries.find(
    (entry) =>
      entry.identity.serverId === identity.serverId &&
      entry.identity.toolName === identity.toolName,
  );
}

function sameToolIdentity(left: ToolGatewayIdentity, right: ToolGatewayIdentity): boolean {
  return left.serverId === right.serverId && left.toolName === right.toolName;
}

function requireCatalogIdentity(
  catalog: ToolGatewayCatalog,
  identity: ToolGatewayIdentity,
): ToolGatewayIdentity {
  const entry = findCatalogEntry(catalog, identity);
  if (!entry) {
    throw new Error(
      `Tool is not present in the workspace catalog: ${identity.serverId}/${identity.toolName}`,
    );
  }
  return entry.identity;
}

function requireCatalogPath(
  catalog: ToolGatewayCatalog,
  path: readonly string[],
): ToolGatewayCatalogEntry {
  const entry = catalog.entries.find(
    (candidate) =>
      candidate.codemodePath.length === path.length &&
      candidate.codemodePath.every((segment, index) => segment === path[index]),
  );
  if (!entry) throw new Error(`Tool is not present in the workspace catalog: ${path.join(".")}`);
  return entry;
}

function isCatalogStaleApiError(
  error: unknown,
): error is OpenGeniApiError | { code: "catalog_stale" } {
  if (
    typeof error !== "object" ||
    error === null ||
    ("outcomeUnknown" in error && error.outcomeUnknown === true) ||
    ("retryable" in error && error.retryable === false)
  )
    return false;
  return (
    (error instanceof OpenGeniApiError &&
      error.status === 409 &&
      error.details?.code === "catalog_stale") ||
    (typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "catalog_stale")
  );
}

function requiredId(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new TypeError(`${label} is required`);
  return normalized;
}

import type { Settings } from "@opengeni/config";
import type { McpServerConnectionRef, ToolAuthNeededPayload } from "@opengeni/contracts";
import type { DestinationPolicyReason } from "@opengeni/network";
import { measureMcpPhase } from "@opengeni/observability";
import { digestCanonicalJson } from "@opengeni/tool-gateway";
import {
  type McpRequestReplayInfo,
  cancelMcpResponseBody,
  mcpDestinationRefusal,
  mcpRequestReplayInfo,
  mcpTransportRequestFailureDiagnostic,
} from "../mcp-network";
import {
  captureMcpOperationDispatch,
  hasActiveRecoverableMcpOperation,
} from "../mcp-operation-dispatch";
import { assertMcpOperationObservationAuthority } from "../mcp-operation-observation";
import {
  type McpToolListCredentialRecorder,
  mcpRequestCredentialDigest,
} from "../mcp-tool-list-cache";
import { NANGO_PROXY_TRANSPORTS as NANGO_PREFLIGHT_TRANSPORTS } from "../nango-transport";
import type {
  LocalMcpServerRegistration,
  PrepareToolsOptions,
} from "../tools/prepare-tools-options";
import {
  authNeededFetchResponse,
  fetchInputForAttempt,
  insufficientScopeAuth,
  mcpRequestDestinationUrl,
  publishAuthNeededForRequest,
  withConnectionHeaders,
} from "./auth-needed";
import type {
  FetchLike,
  ResolveConnectionCredentialInput,
  ResolveConnectionCredentialResult,
} from "./connection-credentials";
import { forbiddenCredentialRefusal } from "./credential-refusal";
import { MCP_TOOL_LIST_CACHE_METHODS } from "./tool-list-cache-binding";
import { mcpOutcomeUncertainResponse } from "./tool-outcomes";

export type McpDestinationPolicyFailure = {
  reason?: DestinationPolicyReason;
  report?: () => Promise<boolean>;
  /**
   * Clears a saved setup diagnostic once the client has actually listed the
   * server's tools: an HTTP 200 can still carry a JSON-RPC error or a tool
   * list the client rejects.
   */
  clearSetupFailure?: () => Promise<boolean>;
};

function mcpRequestHasSession(input: Parameters<FetchLike>[0], init: Parameters<FetchLike>[1]) {
  return new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).has(
    "mcp-session-id",
  );
}

/** Record the credential a setup or tools/list request carries, for the tool list cache. */
export async function recordMcpSetupCredential(
  recorder: McpToolListCredentialRecorder,
  input: string | URL | Request,
  init: RequestInit | undefined,
): Promise<void> {
  const body = typeof init?.body === "string" ? init.body : null;
  if (!body || !MCP_TOOL_LIST_CACHE_METHODS.some((method) => body.includes(`"${method}"`))) return;
  const request = await mcpRequestReplayInfo(input, init);
  if (request.batch || !request.method || !MCP_TOOL_LIST_CACHE_METHODS.includes(request.method)) {
    return;
  }
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init?.headers ?? {}).forEach((value, name) => headers.set(name, value));
  recorder.record(request.method, mcpRequestCredentialDigest(headers));
}

export function connectionBrokerFetch(
  baseFetch: FetchLike,
  config: Settings["mcpServers"][number],
  options: PrepareToolsOptions,
  resolvedMcpConnectionIds: Map<string, string>,
  resolvedMcpToolConnectionIds: Map<string, string>,
  suppressSetupAuthNeeded: boolean,
  setupAuthNeededReasons: Map<string, ToolAuthNeededPayload["reason"]>,
  destinationPolicyFailure: McpDestinationPolicyFailure,
): FetchLike {
  const connectionRef = config.connectionRef;
  if (!connectionRef) {
    return baseFetch;
  }
  const authNeeded = async (
    request: McpRequestReplayInfo,
    auth: Extract<ResolveConnectionCredentialResult, { status: "auth_needed" }>,
  ): Promise<Response> => {
    // A setup request (connect or tools/list) has no tool name.
    if (!request.toolName) setupAuthNeededReasons.set(config.id, auth.reason);
    return await authNeededFetchResponse(
      options,
      config.id,
      request,
      auth,
      connectionRef,
      suppressSetupAuthNeeded,
    );
  };
  return async (input, init) => {
    const request = await mcpRequestReplayInfo(input, init);
    const destinationUrl = mcpRequestDestinationUrl(input);
    const first = await resolveConnectionForRequest(
      options,
      config.id,
      connectionRef,
      destinationUrl,
      request.toolName,
      false,
    );
    if (first.status === "auth_needed") {
      return await authNeeded(request, first);
    }
    if (!request.toolName) setupAuthNeededReasons.delete(config.id);
    recordResolvedMcpConnectionId(resolvedMcpConnectionIds, config, first.connectionId);
    recordResolvedMcpToolConnectionId(
      resolvedMcpToolConnectionIds,
      config,
      request,
      first.connectionId,
    );
    if (!(await authorizeResolvedProviderRequest(first))) {
      return await authNeeded(request, providerRequestAuthorizationDenied(connectionRef, first));
    }
    const setupRequest =
      request.method === "server/discover" ||
      request.method === "initialize" ||
      request.method === "tools/list";
    const send = async (credential: typeof first) => {
      let response: Response;
      try {
        response = await baseFetch(
          fetchInputForAttempt(input),
          withConnectionHeaders(input, init, credential.headers),
        );
      } catch (error) {
        if (setupRequest) {
          const refusal = mcpDestinationRefusal(
            mcpTransportRequestFailureDiagnostic(error)?.destinationPolicyReason,
          );
          const report = credential.reportMcpDestinationRefusal;
          if (refusal && report) {
            destinationPolicyFailure.report = () => report(refusal);
          }
        }
        throw error;
      }
      // Any answer, even 401, proves this deployment found and allowed the
      // address, so a saved destination diagnostic no longer holds.
      const clear = setupRequest ? credential.clearMcpDestinationRefusal : undefined;
      if (clear) {
        try {
          // The broker guards this write by the exact version it resolved.
          await clear();
        } catch {
          // A diagnostic write failure must not replace the provider answer.
        }
      }
      // What the server answered setup, for connection settings: an error
      // (401 renews or asks for sign-in instead) is saved, and listing its
      // tools clears it. A legacy server refuses the `server/discover` probe
      // by design and the client falls back, so a probe counts only when its
      // answer ends setup (403 or a server error).
      // A 404 within an MCP session means only that the session expired; the
      // client starts a new one.
      const failed =
        response.status >= 400 &&
        response.status !== 401 &&
        !(response.status === 404 && mcpRequestHasSession(input, init)) &&
        (request.method !== "server/discover" || response.status === 403 || response.status >= 500);
      // A 403 that says the credential itself isn't accepted counts toward
      // stopping the connection. Any other 403 can be about the request or
      // the network.
      const refused =
        setupRequest &&
        credential.reportMcpCredentialRefused &&
        (await forbiddenCredentialRefusal(response))
          ? credential.reportMcpCredentialRefused
          : undefined;
      const setupAnswer = !setupRequest
        ? undefined
        : response.ok
          ? undefined
          : refused
            ? refused.bind(undefined, response.status)
            : failed && credential.reportMcpSetupFailure
              ? credential.reportMcpSetupFailure.bind(undefined, response.status)
              : undefined;
      // Registered by every accepted setup answer: a turn that then uses its
      // cached tool list sends no tools/list. The client clears it only once
      // it has a list, and a live listing registers it again.
      if (setupRequest) {
        if (response.ok && credential.clearMcpSetupFailure) {
          destinationPolicyFailure.clearSetupFailure = credential.clearMcpSetupFailure;
        } else {
          delete destinationPolicyFailure.clearSetupFailure;
        }
      }
      if (setupAnswer) {
        try {
          await setupAnswer();
        } catch {
          // A diagnostic write failure must not replace the provider answer.
        }
      }
      return response;
    };
    if (request.method === "tools/call") {
      assertMcpOperationObservationAuthority({
        serverId: config.id,
        ...(request.toolName === undefined ? {} : { toolName: request.toolName }),
        destinationDigest: digestCanonicalJson(destinationUrl),
        ...(first.operationAuthorityDigest === undefined
          ? {}
          : { authorityDigest: first.operationAuthorityDigest }),
      });
      if (
        hasActiveRecoverableMcpOperation() &&
        (request.batch ||
          request.id === undefined ||
          request.id === null ||
          !request.operationId ||
          !request.toolName)
      ) {
        throw new Error("Recoverable MCP request is missing its exact dispatch identity");
      }
      // The helper is a no-op without its private context. Always enter it for
      // tools/call so a late transport continuation cannot bypass a closed context.
      await captureMcpOperationDispatch({
        operationId: request.operationId ?? "",
        serverId: config.id,
        toolName: request.toolName ?? "",
        destinationDigest: digestCanonicalJson(destinationUrl),
        authorityDigest: first.operationAuthorityDigest ?? "",
      });
    }
    const response = await send(first);
    if (response.status === 401) {
      const providerFailure = request.replaySafeAfter401
        ? null
        : {
            status: response.status,
            statusText: response.statusText,
            body: await response.text(),
          };
      if (!providerFailure) {
        await cancelMcpResponseBody(response);
      }
      const refreshed = await resolveConnectionForRequest(
        options,
        config.id,
        connectionRef,
        destinationUrl,
        request.toolName,
        true,
      );
      if (refreshed.status === "auth_needed") {
        if (!request.replaySafeAfter401) {
          await publishAuthNeededForRequest(
            options,
            config.id,
            request,
            refreshed,
            connectionRef,
            suppressSetupAuthNeeded,
          );
          return mcpOutcomeUncertainResponse(request, providerFailure!);
        }
        return await authNeeded(request, refreshed);
      }
      recordResolvedMcpConnectionId(resolvedMcpConnectionIds, config, refreshed.connectionId);
      if (!request.replaySafeAfter401) {
        return mcpOutcomeUncertainResponse(request, providerFailure!);
      }
      if (!(await authorizeResolvedProviderRequest(refreshed))) {
        return await authNeeded(
          request,
          providerRequestAuthorizationDenied(connectionRef, refreshed),
        );
      }
      const retry = await send(refreshed);
      if (retry.status === 403) {
        const auth = insufficientScopeAuth(retry.headers, connectionRef, refreshed);
        if (auth) {
          await cancelMcpResponseBody(retry);
          return await authNeeded(request, auth);
        }
        return retry;
      }
      if (retry.status === 401) {
        await cancelMcpResponseBody(retry);
        // Refused twice during setup, so it isn't about one tool.
        if (setupRequest) {
          try {
            await refreshed.reportMcpCredentialRefused?.(retry.status);
          } catch {
            // Saving it must not replace the provider answer.
          }
        }
        return await authNeeded(request, {
          status: "auth_needed",
          reason: "expired",
          providerDomain: connectionRef.providerDomain,
          ...(connectionRef.provider ? { provider: connectionRef.provider } : {}),
          connectionId: refreshed.connectionId,
          ...(refreshed.authoritySource === "host" ? { authoritySource: "host" as const } : {}),
          ...(connectionRef.scopes ? { scopes: connectionRef.scopes } : {}),
          ...(connectionRef.resource ? { resource: connectionRef.resource } : {}),
          ...(connectionRef.selectedResources
            ? { selectedResources: connectionRef.selectedResources }
            : {}),
        });
      }
      return retry;
    }
    if (response.status === 403) {
      const auth = insufficientScopeAuth(response.headers, connectionRef, first);
      if (auth) {
        await cancelMcpResponseBody(response);
        return await authNeeded(request, auth);
      }
      return response;
    }
    return response;
  };
}

async function authorizeResolvedProviderRequest(
  result: Extract<ResolveConnectionCredentialResult, { status: "ok" }>,
): Promise<boolean> {
  try {
    return await measureMcpPhase(
      "provider_authorization",
      () => (result.authorizeProviderRequest ? result.authorizeProviderRequest() : true),
      (allowed) => (allowed ? "completed" : "rejected"),
    );
  } catch {
    return false;
  }
}

function providerRequestAuthorizationDenied(
  connectionRef: McpServerConnectionRef,
  credential: Extract<ResolveConnectionCredentialResult, { status: "ok" }>,
): Extract<ResolveConnectionCredentialResult, { status: "auth_needed" }> {
  return {
    status: "auth_needed",
    reason: "personal_authority_unavailable",
    providerDomain: connectionRef.providerDomain,
    ...(connectionRef.provider ? { provider: connectionRef.provider } : {}),
    connectionId: credential.connectionId,
    ...(credential.authoritySource === "host" ? { authoritySource: "host" as const } : {}),
    ...(connectionRef.scopes ? { scopes: connectionRef.scopes } : {}),
    ...(connectionRef.resource ? { resource: connectionRef.resource } : {}),
    ...(connectionRef.selectedResources
      ? { selectedResources: connectionRef.selectedResources }
      : {}),
  };
}

export function mcpToolConnectionKey(serverId: string, operationId: string): string {
  return `${serverId}\u0000${operationId}`;
}

function recordResolvedMcpToolConnectionId(
  resolvedMcpToolConnectionIds: Map<string, string>,
  config: Settings["mcpServers"][number],
  request: McpRequestReplayInfo,
  connectionId: string,
): void {
  if (request.method !== "tools/call" || !request.operationId) return;
  const key = mcpToolConnectionKey(config.id, request.operationId);
  const existingConnectionId = resolvedMcpToolConnectionIds.get(key);
  if (existingConnectionId !== undefined && existingConnectionId !== connectionId) {
    throw new Error("MCP connection identity changed during tool execution");
  }
  resolvedMcpToolConnectionIds.set(key, connectionId);
}

export function recordResolvedMcpConnectionId(
  resolvedMcpConnectionIds: Map<string, string>,
  config: Settings["mcpServers"][number],
  connectionId: string,
): void {
  const staticConnectionId = config.connectionRef?.connectionId;
  const existingConnectionId = resolvedMcpConnectionIds.get(config.id);
  if (
    connectionId.length === 0 ||
    (staticConnectionId !== undefined && staticConnectionId !== connectionId) ||
    (existingConnectionId !== undefined && existingConnectionId !== connectionId)
  ) {
    throw new Error("MCP connection identity changed during attempt preparation");
  }
  resolvedMcpConnectionIds.set(config.id, connectionId);
}

/** Thrown when a connection cannot serve an approved call; nothing was sent to the provider. */
export class ConnectionApprovalPreflightError extends Error {
  readonly name = "ConnectionApprovalPreflightError";
  constructor(readonly reason: string) {
    super("This connection needs attention before the action can run.");
  }
}

/**
 * The approval preflight of a connection-backed server: one non-refreshing,
 * non-recording credential lookup of the exact connection for the server's own
 * destination. An access token past its expiry still passes when it can be
 * refreshed, because only execution refreshes it.
 */
export function connectionApprovalPreflight(
  options: PrepareToolsOptions,
  serverId: string,
  connectionRef: McpServerConnectionRef,
  destinationUrl: string,
): NonNullable<LocalMcpServerRegistration["preflightCall"]> {
  return async (toolName, _args, preflightOptions) => {
    preflightOptions?.signal?.throwIfAborted();
    if (!options.workspaceId || !options.resolveCredential)
      throw new ConnectionApprovalPreflightError("missing_connection");
    const result = await options.resolveCredential({
      workspaceId: options.workspaceId,
      serverId,
      toolName,
      connectionRef,
      destinationUrl,
      forceRefresh: false,
      credentialResolutionMode: "preflight",
      preflightAcceptsRefreshableExpiry: true,
      // The preflight never sends a provider request, so a proxy-only
      // (Nango) credential is checked like any other connection.
      acceptedTransports: NANGO_PREFLIGHT_TRANSPORTS,
      ...(options.credentialSubjectId ? { subjectId: options.credentialSubjectId } : {}),
    });
    if (result.status !== "ok") throw new ConnectionApprovalPreflightError(result.reason);
  };
}

export async function resolveConnectionForRequest(
  options: PrepareToolsOptions,
  serverId: string,
  connectionRef: McpServerConnectionRef,
  destinationUrl: string,
  toolName: string | undefined,
  forceRefresh: boolean,
  acceptedTransports?: readonly "nango_proxy"[],
): Promise<ResolveConnectionCredentialResult> {
  if (!options.workspaceId || !options.resolveCredential) {
    return {
      status: "auth_needed",
      reason: "missing_connection",
      providerDomain: connectionRef.providerDomain,
      ...(connectionRef.provider ? { provider: connectionRef.provider } : {}),
      ...(connectionRef.connectionId ? { connectionId: connectionRef.connectionId } : {}),
      ...(connectionRef.scopes ? { scopes: connectionRef.scopes } : {}),
      ...(connectionRef.resource ? { resource: connectionRef.resource } : {}),
      ...(connectionRef.selectedResources
        ? { selectedResources: connectionRef.selectedResources }
        : {}),
    };
  }
  const request: ResolveConnectionCredentialInput = {
    workspaceId: options.workspaceId,
    serverId,
    connectionRef,
    destinationUrl,
    forceRefresh,
    ...(toolName ? { toolName } : {}),
    ...(options.credentialSubjectId ? { subjectId: options.credentialSubjectId } : {}),
    ...(acceptedTransports?.length ? { acceptedTransports } : {}),
  };
  try {
    return await measureMcpPhase(
      "credential_resolution",
      () => options.resolveCredential!(request),
      (result) => (result.status === "ok" ? "completed" : "rejected"),
    );
  } catch {
    return {
      status: "auth_needed",
      reason: "refresh_failed",
      providerDomain: connectionRef.providerDomain,
      ...(connectionRef.provider ? { provider: connectionRef.provider } : {}),
      ...(connectionRef.connectionId ? { connectionId: connectionRef.connectionId } : {}),
      ...(connectionRef.scopes ? { scopes: connectionRef.scopes } : {}),
      ...(connectionRef.resource ? { resource: connectionRef.resource } : {}),
      ...(connectionRef.selectedResources
        ? { selectedResources: connectionRef.selectedResources }
        : {}),
    };
  }
}

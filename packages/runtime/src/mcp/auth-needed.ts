import type { McpServerConnectionRef, ToolAuthNeededPayload } from "@opengeni/contracts";
import { type McpRequestReplayInfo, mcpJsonRpcErrorPayloadForRequest } from "../mcp-network";
import type { PrepareToolsOptions } from "../tools/prepare-tools-options";
import type { ResolveConnectionCredentialResult } from "./connection-credentials";

export function insufficientScopeAuth(
  headers: Headers,
  connectionRef: McpServerConnectionRef,
  credential: Extract<ResolveConnectionCredentialResult, { status: "ok" }>,
): Extract<ResolveConnectionCredentialResult, { status: "auth_needed" }> | null {
  const challenge = parseWwwAuthenticate(headers.get("www-authenticate"));
  if (challenge.error !== "insufficient_scope") {
    return null;
  }
  return {
    status: "auth_needed",
    reason: "insufficient_scope",
    providerDomain: connectionRef.providerDomain,
    ...(connectionRef.provider ? { provider: connectionRef.provider } : {}),
    connectionId: credential.connectionId,
    ...(credential.authoritySource === "host" ? { authoritySource: "host" as const } : {}),
    ...(challenge.scope?.length
      ? { scopes: challenge.scope }
      : connectionRef.scopes
        ? { scopes: connectionRef.scopes }
        : {}),
    ...(challenge.resource
      ? { resource: challenge.resource }
      : connectionRef.resource
        ? { resource: connectionRef.resource }
        : {}),
    ...(connectionRef.selectedResources
      ? { selectedResources: connectionRef.selectedResources }
      : {}),
  };
}

export async function authNeededFetchResponse(
  options: PrepareToolsOptions,
  serverId: string,
  request: McpRequestReplayInfo,
  auth: Extract<ResolveConnectionCredentialResult, { status: "auth_needed" }>,
  connectionRef: McpServerConnectionRef,
  suppressSetupAuthNeeded: boolean,
): Promise<Response> {
  await publishAuthNeededForRequest(
    options,
    serverId,
    request,
    auth,
    connectionRef,
    suppressSetupAuthNeeded,
  );
  if (request.toolName) {
    return mcpToolAuthNeededResponse(request);
  }
  return new Response("Authentication required for MCP server connection", {
    status: 401,
  });
}

export async function publishAuthNeededForRequest(
  options: PrepareToolsOptions,
  serverId: string,
  request: McpRequestReplayInfo,
  auth: Extract<ResolveConnectionCredentialResult, { status: "auth_needed" }>,
  connectionRef: McpServerConnectionRef,
  suppressSetupAuthNeeded: boolean,
): Promise<void> {
  if (suppressSetupAuthNeeded && !request.toolName) {
    return;
  }
  const connectionId = auth.connectionId ?? connectionRef.connectionId;
  await publishAuthNeeded(options, {
    serverId,
    toolName: request.toolName ?? null,
    providerDomain: auth.providerDomain,
    ...(auth.provider
      ? { provider: auth.provider }
      : connectionRef.provider
        ? { provider: connectionRef.provider }
        : {}),
    reason: auth.reason,
    ...(connectionId ? { connectionId } : {}),
    ...(auth.authoritySource === "host" || connectionRef.authoritySource === "host"
      ? { authoritySource: "host" as const }
      : {}),
    ...(auth.scopes
      ? { scopes: auth.scopes }
      : connectionRef.scopes
        ? { scopes: connectionRef.scopes }
        : {}),
    ...(auth.resource
      ? { resource: auth.resource }
      : connectionRef.resource
        ? { resource: connectionRef.resource }
        : {}),
    ...(auth.selectedResources
      ? { selectedResources: auth.selectedResources }
      : connectionRef.selectedResources
        ? { selectedResources: connectionRef.selectedResources }
        : {}),
    ...(auth.authorizationUrl ? { authorizationUrl: auth.authorizationUrl } : {}),
    ...(options.subjectId ? { subjectId: options.subjectId } : {}),
  });
}

export async function publishAuthNeeded(
  options: PrepareToolsOptions,
  payload: ToolAuthNeededPayload,
): Promise<boolean> {
  try {
    await options.onAuthNeeded?.(payload);
    return true;
  } catch {
    // Auth-needed events are advisory UI/audit signals; a publisher failure must
    // not turn an auth-recoverable tool condition into a failed agent turn.
    return false;
  }
}

export function mcpRequestDestinationUrl(input: string | URL | Request): string {
  return new URL(input instanceof Request ? input.url : input.toString()).toString();
}

export function withConnectionHeaders(
  input: string | URL | Request,
  init: RequestInit | undefined,
  authHeaders: Record<string, string>,
): RequestInit {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  for (const [name, value] of Object.entries(authHeaders)) {
    headers.set(name, value);
  }
  return { ...init, headers };
}

export function fetchInputForAttempt(input: string | URL | Request): string | URL | Request {
  return input instanceof Request ? input.clone() : input;
}

export function parseWwwAuthenticate(header: string | null): {
  error?: string;
  scope?: string[];
  resource?: string;
} {
  if (!header) {
    return {};
  }
  const bearerIndex = header.toLowerCase().indexOf("bearer");
  if (bearerIndex < 0) {
    return {};
  }
  const paramsText = header.slice(bearerIndex + "bearer".length);
  const params: Record<string, string> = {};
  const re = /([a-zA-Z_][a-zA-Z0-9_-]*)\s*=\s*("(?:[^"\\]|\\.)*"|[^,\s]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(paramsText)) !== null) {
    const raw = match[2]!;
    params[match[1]!.toLowerCase()] = raw.startsWith('"')
      ? raw.slice(1, -1).replace(/\\"/g, '"')
      : raw;
  }
  return {
    ...(params.error ? { error: params.error } : {}),
    ...(params.scope ? { scope: params.scope.split(/\s+/).filter(Boolean) } : {}),
    ...(params.resource ? { resource: params.resource } : {}),
  };
}

// Application-defined JSON-RPC error code marking "this tool call needs a
// connection". The broker uses an error response because this condition occurs
// before a provider tool result exists. PrefixedMcpServer converts the thrown
// McpError into an MCP-shaped `{ isError: true }` output for the model.
export const MCP_AUTH_NEEDED_ERROR = {
  // Opengeni application-defined JSON-RPC code. Keep this positive so it cannot
  // collide with MCP SDK transport errors such as RequestTimeout (-32001).
  code: 40_101,
  message: "Authentication required - a connection link was posted to the session.",
} as const;

function mcpToolAuthNeededResponse(request: McpRequestReplayInfo): Response {
  return new Response(
    JSON.stringify(
      mcpJsonRpcErrorPayloadForRequest(request, {
        code: MCP_AUTH_NEEDED_ERROR.code,
        message: MCP_AUTH_NEEDED_ERROR.message,
      }),
    ),
    {
      status: 200,
      headers: { "content-type": "application/json" },
    },
  );
}

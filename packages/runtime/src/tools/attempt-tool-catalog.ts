import { CODEX_APPS_MCP_SERVER_ID } from "@opengeni/codex";
import type { Settings } from "@opengeni/config";
import {
  EDITABLE_ARTIFACT_MCP_CODEMODE_PATHS,
  FIRST_PARTY_MCP_CALLER_META_KEY,
  FIRST_PARTY_MCP_MODEL_CALL_ID_META_KEY,
  type ToolGatewayCaller,
  mcpToolRecommendsApproval,
} from "@opengeni/contracts";
import type { ToolGatewayDefinition } from "@opengeni/tool-gateway";

/**
 * Identity Opengeni advertises to MCP servers as `_meta.opengeni` on every
 * tools/call, so a server can correlate the call with a workspace, session,
 * turn, and causal human. It is trusted worker scope, set after caller
 * transport metadata so a caller cannot replace it, and it is informational:
 * a server must still authorize with the connection's own credential.
 */
export type McpCallIdentity = {
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  initiatingHumanSubjectId: string | null;
  initiatingHumanExternalIdentity?: { source: string; externalId: string } | null;
};

/**
 * MCP `_meta` for one gateway call. The first-party server also learns which
 * attempt surface issued it, so it can tell a read whose output reached the
 * model from one a Codemode script kept to itself, and for a model call the
 * model's own call id, which names that output in conversation history. Set
 * last, so transport metadata can never claim another caller or call. Third-
 * party servers never see either.
 */
export function attemptToolCallMeta(
  serverId: string,
  context: {
    operationId: string;
    caller: Pick<ToolGatewayCaller, "kind">;
    sourceCallId?: string;
    transportMeta?: Record<string, unknown> | null;
  },
  callIdentity?: McpCallIdentity,
): Record<string, unknown> {
  const {
    [FIRST_PARTY_MCP_CALLER_META_KEY]: _ignoredCaller,
    [FIRST_PARTY_MCP_MODEL_CALL_ID_META_KEY]: _ignoredCallId,
    ...transportMeta
  } = context.transportMeta ?? {};
  return {
    ...transportMeta,
    opengeniOperationId: context.operationId,
    ...(serverId === "opengeni" ? { [FIRST_PARTY_MCP_CALLER_META_KEY]: context.caller.kind } : {}),
    ...(serverId === "opengeni" && context.caller.kind === "model" && context.sourceCallId
      ? { [FIRST_PARTY_MCP_MODEL_CALL_ID_META_KEY]: context.sourceCallId }
      : {}),
    // Trusted worker scope; spread after transport metadata so a caller cannot spoof it.
    ...(callIdentity
      ? {
          opengeni: Object.fromEntries(
            Object.entries(callIdentity).filter(([, value]) => value !== undefined),
          ),
        }
      : {}),
  };
}

/** `[server, tool]`, where server is the server's namespace (mcpServerNamespace). */
export function attemptToolCodemodePath(
  serverId: string,
  toolName: string,
  namespace = serverId,
): readonly string[] {
  if (serverId === "opengeni") {
    const path =
      EDITABLE_ARTIFACT_MCP_CODEMODE_PATHS[
        toolName as keyof typeof EDITABLE_ARTIFACT_MCP_CODEMODE_PATHS
      ];
    if (path) return path;
  }
  return [namespace, toolName];
}

export function attemptToolSource(serverId: string): ToolGatewayDefinition["source"] {
  if (serverId === "opengeni" || serverId === "files" || serverId === "docs") {
    return serverId;
  }
  if (serverId === CODEX_APPS_MCP_SERVER_ID) return "codex_apps";
  return "mcp";
}

export function attemptToolApproval(
  config: Settings["mcpServers"][number],
  toolName: string,
  tool: object,
): ToolGatewayDefinition["approval"] {
  if (
    config.requireApproval === true ||
    (Array.isArray(config.requireApproval) && config.requireApproval.includes(toolName)) ||
    (attemptToolSource(config.id) === "mcp" && mcpToolRecommendsApproval(tool))
  ) {
    return "human";
  }
  return config.connectionRef ? "policy" : "none";
}

import {
  ToolGatewayCallRequest,
  ToolGatewayCallResponse,
  ToolGatewayCatalog,
  ToolGatewayInvokeRequest,
  ToolGatewayInvokeResponse,
  ToolGatewayManifestRequest,
  ToolGatewayManifestResponse,
  ToolGatewayResolveRequest,
  ToolGatewayResolvedTool,
  ToolGatewaySiteReadinessRequest,
  ToolGatewaySiteReadinessResponse,
} from "@opengeni/contracts";
import type { SessionProxyContext } from "./session-proxy";
import type { ToolGatewayIdentity, ToolGatewayResult } from "./types";
import { readResponse } from "./text-choice-response";

type MaybePromise<T> = T | Promise<T>;
export type AppTools = {
  /** Exact public tools, including their names, descriptions and schemas. */
  identities(context: SessionProxyContext): MaybePromise<readonly ToolGatewayIdentity[]>;
  /** Return only user-facing data. Never pass through an unexamined MCP result. */
  project(
    identity: ToolGatewayIdentity,
    result: ToolGatewayResult,
    context: SessionProxyContext,
  ): MaybePromise<{
    text?: string;
    structuredContent?: Record<string, unknown>;
  } | null>;
};

export type PreparedTool = {
  body?: Record<string, unknown>;
  stale?: true;
  project(value: unknown): unknown;
};

const key = (id: ToolGatewayIdentity) => JSON.stringify([id.serverId, id.toolName]);

/** Resolve symbolic or viewer-dependent targets as the authenticated caller,
 * then bind execution to that exact definition. Never mint an approval here. */
export async function prepareAppTool(
  hooks: AppTools,
  context: SessionProxyContext,
  input: unknown,
): Promise<PreparedTool | undefined> {
  const ids = new Set((await hooks.identities(context)).map(key));
  const allowed = (id: ToolGatewayIdentity) => ids.has(key(id));
  const check = (tool: ToolGatewayResolvedTool) => {
    if (!allowed(tool.entry.identity)) throw new Error("Unexpected tool");
    return tool;
  };
  async function project(id: ToolGatewayIdentity, result: ToolGatewayResult) {
    const view = await hooks.project(id, result, context);
    if (!view || (view.text !== undefined && typeof view.text !== "string"))
      throw new Error("No public tool result");
    return {
      content: view.text === undefined ? [] : [{ type: "text", text: view.text }],
      ...(view.structuredContent ? { structuredContent: view.structuredContent } : {}),
      ...(result.isError ? { isError: true } : {}),
    };
  }
  switch (context.route!.segments[1]) {
    case "catalog":
      return {
        project(value) {
          const {
            accountId: _account,
            // Only for approvals, which this proxy never makes.
            accounts: _accounts,
            entries,
            ...catalog
          } = readResponse(ToolGatewayCatalog, value);
          if (catalog.workspaceId !== context.workspaceId) throw new Error("Unexpected workspace");
          return { ...catalog, entries: entries.filter((entry) => allowed(entry.identity)) };
        },
      };
    case "manifest": {
      const body = ToolGatewayManifestRequest.safeParse(input).data;
      if (!body || !body.identities.every(allowed)) return;
      return {
        body,
        project(value) {
          const manifest = readResponse(ToolGatewayManifestResponse, value);
          manifest.tools.forEach(check);
          return manifest;
        },
      };
    }
    case "resolve": {
      const body = ToolGatewayResolveRequest.safeParse(input).data;
      if (!body || ("identity" in body.target && !allowed(body.target.identity))) return;
      return { body, project: (value) => check(readResponse(ToolGatewayResolvedTool, value)) };
    }
    case "readiness": {
      const body = ToolGatewaySiteReadinessRequest.safeParse(input).data;
      if (!body || !body.targets.every((t) => "identity" in t && allowed(t.identity))) return;
      return {
        body,
        project(value) {
          const response = readResponse(ToolGatewaySiteReadinessResponse, value);
          if (!response.tools.every((t) => "identity" in t.target && allowed(t.target.identity)))
            throw new Error("Unexpected readiness");
          return response;
        },
      };
    }
    case "calls": {
      const body = ToolGatewayCallRequest.safeParse(input).data;
      if (!body || !allowed(body.identity) || body.approvalToken || body.siteArtifactId) return;
      return {
        body,
        async project(value) {
          const call = readResponse(ToolGatewayCallResponse, value);
          if (
            (body.operationId && call.operationId !== body.operationId) ||
            call.catalogDigest !== body.catalogDigest
          )
            throw new Error("Unexpected tool call");
          return { ...call, result: await project(body.identity, call.result) };
        },
      };
    }
    case "invoke": {
      const body = ToolGatewayInvokeRequest.safeParse(input).data;
      if (
        !body ||
        body.approvalToken ||
        ("identity" in body.target && !allowed(body.target.identity))
      )
        return;
      const { target, siteArtifactId, siteVersionId } = body;
      const tool = readResponse(
        ToolGatewayResolvedTool,
        await context.client.requestJson(
          "POST",
          `/v1/workspaces/${encodeURIComponent(context.workspaceId)}/tools/resolve`,
          { target, siteArtifactId, siteVersionId },
          {},
          { signal: context.request.signal },
        ),
      );
      if (!allowed(tool.entry.identity)) return;
      if (body.expectedDefinitionDigest && body.expectedDefinitionDigest !== tool.definitionDigest)
        return {
          stale: true,
          project() {
            throw new Error("Stale definition");
          },
        };
      body.expectedDefinitionDigest = tool.definitionDigest;
      return {
        body,
        async project(value) {
          const call = readResponse(ToolGatewayInvokeResponse, value);
          if (
            call.operationId !== body.operationId ||
            call.tool.definitionDigest !== tool.definitionDigest ||
            key(call.tool.entry.identity) !== key(tool.entry.identity)
          )
            throw new Error("Unexpected tool invocation");
          return { ...call, result: await project(tool.entry.identity, call.result) };
        },
      };
    }
    default:
      return;
  }
}

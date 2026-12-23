import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ToolGatewayInvokeResponse } from "@opengeni/contracts";
import { action, errorEnvelope, failure, inWorkspace, tool, webOrigin } from "./call-context";
import { APPROVAL_LINK_MAX_BYTES, INVOKE_ACTION, ToolCallInput, ToolsSearchInput } from "./inputs";
import { json } from "../organization-mcp/results";

type CatalogEntry = {
  identity: { serverId: string; toolName: string };
  modelName?: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  approval?: string;
  permission?: { decision?: string; fromSetting?: boolean };
  source?: string;
};

/**
 * What a call needs, for an outside agent: `none`, `human` (the person
 * approves each call) or `blocked` (refused), and whether that comes from the
 * tool itself or from the person's and workspace's tool settings.
 */
export function toolsSearchApproval(entry: Pick<CatalogEntry, "approval" | "permission">): {
  approval: "none" | "human" | "blocked";
  approvalSource: "tool" | "policy";
} {
  const decision = entry.permission?.decision;
  const approvalSource = entry.permission?.fromSetting === true ? "policy" : "tool";
  if (decision === "block") return { approval: "blocked", approvalSource };
  if (decision === "ask" || entry.approval === "human")
    return { approval: "human", approvalSource };
  return { approval: "none", approvalSource };
}

export const toolsSearch = tool({
  name: "tools_search",
  title: "Find workspace tools",
  description:
    "Find the tools Opengeni agents use in this workspace (its connected apps, MCP servers and Opengeni's own), including ones that need the person's approval (approval: human) and ones their tool settings block (approval: blocked). approvalSource says whether that comes from the tool or from tool settings. Call one with tool_call.",
  input: ToolsSearchInput,
  readOnly: true,
  run: async (context, args) =>
    inWorkspace(context, args.workspaceId, async (workspaceId) => {
      const catalog = await action(context, "GET /v1/workspaces/:workspaceId/tools/catalog", {
        pathParameters: { workspaceId },
      });
      if (!catalog.ok) return catalog.result;
      const entries = ((catalog.body as { entries?: CatalogEntry[] })?.entries ?? []).filter(
        (entry) => entry?.identity,
      );
      const words = args.query
        .toLowerCase()
        .split(/[^a-z0-9]+/u)
        .filter(Boolean);
      const scored = entries
        .map((entry) => {
          const name =
            `${entry.identity.serverId} ${entry.identity.toolName} ${entry.modelName ?? ""} ${entry.title ?? ""}`.toLowerCase();
          const text = (entry.description ?? "").toLowerCase();
          const score = words.reduce(
            (total, word) => total + (name.includes(word) ? 3 : text.includes(word) ? 1 : 0),
            0,
          );
          return { entry, score };
        })
        .filter((candidate) => words.length === 0 || candidate.score > 0)
        .sort((left, right) => right.score - left.score);
      return json({
        total: scored.length,
        tools: scored.slice(0, args.limit).map(({ entry }) => ({
          serverId: entry.identity.serverId,
          toolName: entry.identity.toolName,
          ...(entry.title ? { title: entry.title } : {}),
          ...(entry.description ? { description: entry.description.slice(0, 1_000) } : {}),
          ...toolsSearchApproval(entry),
          ...(args.includeSchemas && entry.inputSchema ? { inputSchema: entry.inputSchema } : {}),
        })),
      });
    }),
});

/** A link where the person approves exactly this call in the Opengeni app. */
export function toolApprovalUrl(
  origin: string,
  workspaceId: string,
  call: {
    serverId: string;
    toolName: string;
    arguments: Record<string, unknown>;
    operationId: string;
  },
): string | null {
  const fragment = Buffer.from(JSON.stringify(call)).toString("base64url");
  if (fragment.length > APPROVAL_LINK_MAX_BYTES) return null;
  return `${new URL(`/workspaces/${workspaceId}/tool-approval`, origin).href}#${fragment}`;
}

export const toolCall = tool({
  name: "tool_call",
  title: "Call a workspace tool",
  description:
    "Call a tool from tools_search as the person, with their connected accounts. A tool that needs approval returns needsApproval and a link: show it to the person, and after they approve call again with the same operationId; it runs once. A result with retrySafe false may already have run: check before calling again with a new operationId.",
  input: ToolCallInput,
  readOnly: false,
  run: async (context, args) =>
    inWorkspace(context, args.workspaceId, async (workspaceId) => {
      const operationId = args.operationId ?? crypto.randomUUID();
      const invoked = await action(
        context,
        INVOKE_ACTION,
        {
          pathParameters: { workspaceId },
          body: {
            target: {
              identity: { serverId: args.serverId, toolName: args.toolName },
            },
            operationId,
            arguments: args.arguments,
          },
        },
        { claimStoredApproval: true },
      );
      if (!invoked.ok) {
        const reason = errorEnvelope(invoked.body).details?.code;
        if (invoked.status === 409 && reason === "tool_gateway_approval_required") {
          const url = toolApprovalUrl(webOrigin(context), workspaceId, {
            serverId: args.serverId,
            toolName: args.toolName,
            arguments: args.arguments,
            operationId,
          });
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  needsApproval: true,
                  operationId,
                  ...(url
                    ? { approvalUrl: url }
                    : {
                        hint: "These arguments are too large for an approval link; ask an Opengeni chat to make this call instead.",
                      }),
                  retrySafe: true,
                  next: "Show the link to the person. After they approve, call tool_call again with the same arguments and this operationId within 5 minutes.",
                }),
              },
            ],
            isError: true,
          };
        }
        return { ...invoked.result, content: [...invoked.result.content] };
      }
      const parsed = ToolGatewayInvokeResponse.safeParse(invoked.body);
      if (!parsed.success)
        return failure("The tool answered in an unexpected shape.", {
          operationId,
          retrySafe: false,
          outcomeUnknown: true,
        });
      const result = parsed.data.result as CallToolResult;
      return {
        ...result,
        content: [
          ...(result.content ?? []),
          { type: "text", text: JSON.stringify({ operationId }) },
        ],
      };
    }),
});

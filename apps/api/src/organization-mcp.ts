import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  type Icon,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { callNamedTool, findNamedTool, namedToolDescriptors } from "./organization-mcp-tools";
import type { OrganizationActionContext } from "./organization-mcp/caller";
import { describeActionResult, searchActions } from "./organization-mcp/catalog-search";
import { failure, invalid, json } from "./organization-mcp/results";
import { callOrganizationAction } from "./organization-mcp/run";

export {
  type OrganizationMcpCaller,
  externalPersonWorkspace,
  actionInOneWorkspace,
  type OrganizationActionContext,
} from "./organization-mcp/caller";
export {
  searchActions,
  describeActionResult,
  describeAction,
} from "./organization-mcp/catalog-search";
export * from "./organization-mcp/run";

export const OrganizationActionSearchInput = z
  .object({
    query: z.string().max(200).default(""),
    limit: z.number().int().min(1).max(50).default(20),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

export const OrganizationActionDescribeInput = z
  .object({ id: z.string().min(1).max(300) })
  .strict();

export const OrganizationActionCallInput = z
  .object({
    id: z.string().min(1).max(300),
    pathParameters: z.record(z.string(), z.string().min(1).max(1024)).default({}),
    query: z
      .record(
        z.string(),
        z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]),
      )
      .default({}),
    body: z.unknown().optional(),
  })
  .strict();

const SearchInput = OrganizationActionSearchInput;

const DescribeInput = OrganizationActionDescribeInput;

const CallInput = OrganizationActionCallInput;

const TOOLS = [
  {
    name: "opengeni_actions_search",
    title: "Find Opengeni actions",
    description:
      "Search every action available in Opengeni: sessions and chats, workspaces, people, knowledge, files, schedules, connections, models, keys, billing and settings. Returns action ids to describe and call. An empty query lists everything, page by page.",
    inputSchema: z.toJSONSchema(SearchInput, { io: "input" }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "opengeni_action_describe",
    title: "Describe an Opengeni action",
    description:
      "Show an action's method, path, path parameters and the JSON schema of its input, so it can be called correctly.",
    inputSchema: z.toJSONSchema(DescribeInput, { io: "input" }),
    annotations: { readOnlyHint: true },
  },
  {
    name: "opengeni_action_call",
    title: "Run an Opengeni action",
    description:
      "Run one Opengeni action as this connection, with exactly the access it was given. Pass path parameters (for example workspaceId), query parameters and a JSON body. Returns the HTTP status and response.",
    inputSchema: z.toJSONSchema(CallInput, { io: "input" }),
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
] as const;

/** The brand mark from `apps/web/public/favicon.svg`. */
const BRAND_MARK_PATH =
  "M251 83.5966L207 109L163 83.5966L119 109L75 83.5966L141 45.4915A44 44 0 0 1 185 45.4915ZM185.25 172.3642A44.5 44.5 0 0 1 140.75 172.3642L75 134.4034L119 109L163 134.4034L207 109L251 134.4034Z";

function brandMarkSvgDataUri(fill: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="71 17 184 184" width="184" height="184"><path fill="${fill}" d="${BRAND_MARK_PATH}"/></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

/**
 * MCP `serverInfo.icons` (spec 2025-11-25). Self-contained data URIs work for
 * every deployment; the web app's PNG is added when its public origin is known.
 */
export function organizationMcpIcons(publicOrigin: string | null): Icon[] {
  const icons: Icon[] = [
    {
      src: brandMarkSvgDataUri("#111111"),
      mimeType: "image/svg+xml",
      sizes: ["any"],
      theme: "light",
    },
    {
      src: brandMarkSvgDataUri("#FFFFFF"),
      mimeType: "image/svg+xml",
      sizes: ["any"],
      theme: "dark",
    },
  ];
  if (publicOrigin) {
    icons.push({
      src: new URL("/icon-512.png", publicOrigin).href,
      mimeType: "image/png",
      sizes: ["512x512"],
      theme: "light",
    });
  }
  return icons;
}

export function buildOrganizationMcpServer(input: OrganizationActionContext): Server {
  const server = new Server(
    {
      name: "opengeni",
      title: "Opengeni",
      version: "1.0.0",
      websiteUrl: "https://opengeni.ai",
      icons: organizationMcpIcons(input.publicOrigin ?? null),
    },
    {
      capabilities: { tools: {} },
      instructions:
        "Opengeni runs agents in the cloud. Hand work over with delegate and follow it with wait_for (done means the chat's turn finished with a final answer); session_send adds a follow-up. Use the workspace's apps (apps_list, app_query, app_write), share what you built (app_save, app_publish, file_save), tools (tools_search, tool_call; approval-gated calls return a link for the person), Skills and Knowledge (knowledge_search, knowledge_save). skills_sync uploads Skills as Personal unless scope is workspace or organization (which may wait for review, per the workspace's Agent learning setting); direction pull gets the workspace's Skills; direction repository syncs a public GitHub repository's Skill folders. The remote agent doesn't see this computer: give it a self-contained brief, and never put secrets in a message. Tools use this connection's default workspace (workspace_use) when you leave workspaceId out. Schedules, agents (their instructions), workspace instructions and anything else: opengeni_actions_search, opengeni_action_describe, then opengeni_action_call.",
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      ...namedToolDescriptors(),
      ...TOOLS.map((tool) => ({
        ...tool,
        inputSchema: tool.inputSchema as never,
      })),
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const args = request.params.arguments ?? {};
    const wait = (await input.admit?.(request.params.name)) ?? 0;
    if (wait > 0)
      return failure(
        `Too many calls from this connection: try again in ${wait} seconds. Nothing was run, so retrying is safe.`,
      );
    const named = findNamedTool(request.params.name);
    if (named) return await callNamedTool(input, named, args);
    switch (request.params.name) {
      case "opengeni_actions_search": {
        const parsed = SearchInput.safeParse(args);
        if (!parsed.success) return invalid(parsed.error);
        return json(searchActions(parsed.data));
      }
      case "opengeni_action_describe": {
        const parsed = DescribeInput.safeParse(args);
        if (!parsed.success) return invalid(parsed.error);
        return describeActionResult(parsed.data.id);
      }
      case "opengeni_action_call": {
        const parsed = CallInput.safeParse(args);
        if (!parsed.success) return invalid(parsed.error);
        return await callOrganizationAction(input, parsed.data);
      }
      default:
        return failure(`Unknown tool ${request.params.name}.`);
    }
  });
  return server;
}

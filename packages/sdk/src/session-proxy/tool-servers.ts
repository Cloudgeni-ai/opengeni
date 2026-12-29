import { resolveToolTokenSecret } from "../tool-auth";
import type { CreateSessionRequest } from "../types";
import { ProxyRejection } from "./rejections";
import type { SessionProxyToolServer } from "./types";

type NormalizedToolServer = SessionProxyToolServer & {
  url: string;
  id: string;
  secret: string;
};

export function normalizeToolServer(toolServer: SessionProxyToolServer): NormalizedToolServer {
  const configured =
    toolServer.url ??
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
      ?.OPENGENI_TOOL_SERVER_URL;
  let url: URL;
  try {
    url = new URL(configured ?? "");
  } catch {
    throw new TypeError(
      "toolServer.url (or OPENGENI_TOOL_SERVER_URL) must be an absolute https:// URL.",
    );
  }
  if (url.protocol !== "https:") {
    // Opengeni calls the tool server from its own network; use a tunnel locally.
    throw new TypeError("toolServer.url must be an absolute https:// URL.");
  }
  const id = toolServer.id ?? "app";
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new TypeError("toolServer.id may contain only letters, digits, _ and -.");
  }
  const ask = toolServer.approvals?.ask;
  if (ask !== undefined && ask !== true && !(Array.isArray(ask) && ask.every(isToolName))) {
    throw new TypeError("toolServer.approvals.ask must be true or a list of tool names.");
  }
  const eager = toolServer.eager;
  if (eager !== undefined && eager !== true && !(Array.isArray(eager) && eager.every(isToolName))) {
    throw new TypeError("toolServer.eager must be true or a list of tool names.");
  }
  // Resolve now so a missing secret fails at startup, not on the first chat.
  return {
    ...toolServer,
    url: configured!,
    id,
    secret: resolveToolTokenSecret(toolServer.secret),
  };
}

function isToolName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Attach the product tool server with a fresh per-user token. An id collision
 * in the browser's own create request is the browser's error; one returned by
 * `createSession` is the product's, so it fails as a server error.
 */
export function withToolServer(
  created: CreateSessionRequest,
  toolServer: NormalizedToolServer,
  token: string,
  from: "browser" | "createSession",
): CreateSessionRequest {
  const servers = created.mcpServers ?? [];
  if (servers.some((server) => server.id === toolServer.id)) {
    if (from === "createSession") {
      throw new TypeError(
        `createSession already attaches an MCP server with the toolServer id "${toolServer.id}".`,
      );
    }
    throw new ProxyRejection(
      400,
      "tool_server_id_taken",
      `An MCP server with the tool server id "${toolServer.id}" is already attached.`,
    );
  }
  const ask = toolServer.approvals?.ask;
  const eager =
    toolServer.eager === true
      ? true
      : toolServer.eager?.length
        ? [...new Set(toolServer.eager)]
        : undefined;
  const tools = created.tools;
  return {
    ...created,
    mcpServers: [
      ...servers,
      {
        id: toolServer.id,
        ...(toolServer.name ? { name: toolServer.name } : {}),
        url: toolServer.url,
        headers: { Authorization: `Bearer ${token}` },
        ...(ask === true ? { requireApproval: true } : ask?.length ? { requireApproval: ask } : {}),
        ...(eager !== undefined ? { eager } : {}),
      },
    ],
    // Omitted tools keep workspace defaults; the attachment alone selects the
    // server, and its `eager` marker names the first-request tools. An explicit
    // allow-list without an `eager` choice gets every server tool on the first
    // request.
    ...(Array.isArray(tools) && !tools.some((tool) => tool.id === toolServer.id)
      ? {
          tools: [...tools, { kind: "mcp" as const, id: toolServer.id, eager: eager ?? true }],
        }
      : {}),
  };
}

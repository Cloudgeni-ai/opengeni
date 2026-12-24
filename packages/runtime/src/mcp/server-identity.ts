import type { MCPServer } from "@openai/agents";
import { CODEX_APPS_MCP_SERVER_ID, CODEX_APPS_MCP_URL } from "@opengeni/codex";
import { type Settings, firstPartyMcpInternalBaseUrl } from "@opengeni/config";
import type { McpAccountRouteLabel } from "@opengeni/contracts";
import { createHash } from "node:crypto";

/** "Gmail — alice@example.com · Yours" → "alice@example.com · Yours". */
export function onlyAccountName(route: McpAccountRouteLabel): string {
  const prefix = `${route.connector} — `;
  return route.model.startsWith(prefix) ? route.model.slice(prefix.length) : route.model;
}

export function mcpServerRegistryId(server: MCPServer): string {
  const registryId = (server as MCPServer & { registryId?: unknown }).registryId;
  return typeof registryId === "string" && registryId.length > 0 ? registryId : server.name;
}

/**
 * Stable, secret-free execution identity for an MCP server without a connection row.
 * Tool permission rules are keyed by this value, so it depends on the exact URL string:
 * changing a server's URL orphans the rules saved for the old one. A workspace connector whose
 * address an admin changed keeps its first one: use `mcpServerApprovalConnectionId` wherever the
 * configured server is at hand. Every caller that reads or writes those rules must derive the
 * identity through one of these two functions.
 */
export function sessionMcpApprovalConnectionId(serverId: string, url: string): string {
  const targetHash = createHash("sha256").update(url, "utf8").digest("hex");
  return `session-mcp:${serverId}:${targetHash}`;
}

/** {@link sessionMcpApprovalConnectionId} of a configured server, stable across an address change. */
export function mcpServerApprovalConnectionId(
  server: Pick<Settings["mcpServers"][number], "id" | "url" | "approvalIdentityUrl">,
): string {
  return sessionMcpApprovalConnectionId(server.id, server.approvalIdentityUrl ?? server.url);
}

export function resolvedMcpConnectionId(
  server: Settings["mcpServers"][number],
  resolvedMcpConnectionIds?: ReadonlyMap<string, string>,
): string | null {
  const staticConnectionId = server.connectionRef?.connectionId ?? null;
  const resolvedConnectionId = resolvedMcpConnectionIds?.get(server.id) ?? null;
  if (staticConnectionId && resolvedConnectionId && staticConnectionId !== resolvedConnectionId) {
    throw new Error("MCP connection identity changed between configuration and preparation");
  }
  return resolvedConnectionId ?? staticConnectionId;
}

// The first-party MCP permission set signed into a worker's delegated token
// when the session does not specify its own. POWERFUL BY DEFAULT: it carries
// every permission that unlocks a first-party tool — session orchestration
// (sessions:*), vault secrets (secrets:list/use/write), rigs:use
// (list/get/propose/verify only), and GitHub (github:use) — so agents are fully capable out of the box. A user DEMOTES a
// specific session by setting a narrower session.firstPartyMcpPermissions (the
// create-session permission picker), which the worker uses instead. Account-
// level scopes (billing/account/members/api_keys/workspace:admin) are
// intentionally excluded: they gate no first-party tool and are not agent
// capabilities. (A finer-grained capability model comes later.)
// codex_apps is third-party-by-trust (the external ChatGPT connectors backend)
// but needs DYNAMIC auth, so it is its own category — deliberately NOT folded
// into the first-party allowlist, which would wrongly sign an Opengeni delegated
// token to chatgpt.com.
export function isCodexAppsMcpServer(config: Settings["mcpServers"][number]): boolean {
  if (config.id !== CODEX_APPS_MCP_SERVER_ID) return false;
  try {
    return new URL(config.url).href === new URL(CODEX_APPS_MCP_URL).href;
  } catch {
    return false;
  }
}

export function isFirstPartyMcpServer(
  settings: Settings,
  config: Settings["mcpServers"][number],
): boolean {
  if (!["opengeni", "files", "docs"].includes(config.id)) {
    return false;
  }
  if (config.url.includes("{workspaceId}")) {
    return true;
  }
  const url = normalizeUrl(config.url);
  if (!url) {
    return false;
  }
  return firstPartyMcpUrls(settings).some((candidate) => candidate === url);
}

function firstPartyMcpUrls(settings: Settings): string[] {
  const candidates = [settings.opengeniMcpUrl, firstPartyMcpInternalBaseUrl(settings)].filter(
    (value): value is string => Boolean(value),
  );
  const urls = new Set<string>();
  for (const candidate of candidates) {
    const base = normalizeUrl(candidate);
    if (!base) continue;
    urls.add(base);
    for (const suffix of ["docs", "files"] as const) {
      const scoped = new URL(base);
      scoped.pathname = `${scoped.pathname.replace(/\/+$/, "")}/${suffix}`;
      const normalizedScoped = normalizeUrl(scoped.toString());
      if (normalizedScoped) urls.add(normalizedScoped);
    }
  }
  return [...urls];
}

function normalizeUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    url.hash = "";
    url.pathname = url.pathname.replace(/\/+$/, "");
    return url.toString();
  } catch {
    return null;
  }
}

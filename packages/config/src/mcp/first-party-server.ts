import type { Settings } from "../settings/schema";

/**
 * Setup bound for Opengeni's own MCP servers. They are the deployment's API,
 * which is briefly slow while it restarts or is under load; the client's
 * 5-second default turned that into failed turns. Tool calls are unaffected.
 */
export const FIRST_PARTY_MCP_SETUP_TIMEOUT_MS = 30_000;

/**
 * Call bound for Opengeni's own tools. The API bounds each of them itself;
 * some, like publishing a large file, rightly take minutes. The client's
 * 60-second default gave up on those while the API went on to finish them,
 * leaving the agent an ambiguous timeout for work that succeeded. Four
 * minutes stays inside the API server's 255-second idle timeout, which ends a
 * response that sends nothing for longer. A cancelled turn still aborts a
 * call at once.
 */
export const FIRST_PARTY_MCP_CALL_TIMEOUT_MS = 4 * 60_000;

export function ensureBuiltInMcpServers(settings: Settings): Settings["mcpServers"] {
  const existing = settings.mcpServers.filter((server) => server.id !== "opengeni");
  const firstPartyMcpUrl = firstPartyMcpServerUrl(settings);
  const firstPartyFilesMcpUrl = firstPartyFilesMcpServerUrl(firstPartyMcpUrl);
  const firstPartyDocsMcpUrl = firstPartyDocumentsMcpServerUrl(firstPartyMcpUrl);
  const hasFiles = existing.some((server) => server.id === "files");
  const hasDocs = existing.some((server) => server.id === "docs");
  return [
    {
      id: "opengeni",
      name: "Opengeni",
      url: firstPartyMcpUrl,
      // The opengeni server's tools/list response is permission-scoped: it
      // varies by the calling session's delegated grant (e.g. a manager
      // session sees sessions_*/environment_* tools that a worker session
      // does not). The OpenAI Agents SDK caches tools/list in a process-global
      // map keyed only by the MCP server name, which is identical for every
      // session in the worker process. Caching here would let the first
      // session to warm the cache dictate what every later session sees,
      // regardless of permissions. tools/list is a cheap per-turn call, so we
      // never cache it. (The files server pins allowedTools to a single
      // permission-invariant tool and docs is already uncached, so both stay
      // safe to cache / leave as-is.)
      cacheToolsList: false,
      timeoutMs: FIRST_PARTY_MCP_CALL_TIMEOUT_MS,
      setupTimeoutMs: FIRST_PARTY_MCP_SETUP_TIMEOUT_MS,
      // App actions act as a person. The worker decides per call whether one
      // waits for the person's confirmation in the chat (a change without full
      // access) or runs at once (a read, or full access); the API enforces it.
      // A bot send follows the person's own Slack send permission in an
      // interactive chat; the worker decides it per call the same way.
      // An agent's request to attach a repository always waits for a person,
      // and the API attaches only a call a person approved.
      requireApproval: [
        "admin_action_call",
        "slack_bot_send_prepared_message",
        "github_repository_attach",
      ],
    },
    ...(hasFiles
      ? []
      : [
          {
            id: "files",
            name: "Files",
            url: firstPartyFilesMcpUrl,
            allowedTools: ["files_get_download_url"],
            cacheToolsList: true,
            setupTimeoutMs: FIRST_PARTY_MCP_SETUP_TIMEOUT_MS,
          },
        ]),
    ...(hasDocs
      ? []
      : [
          {
            id: "docs",
            name: "Knowledge",
            url: firstPartyDocsMcpUrl,
            allowedTools: ["knowledge_search", "knowledge_get", "knowledge_browse"],
            cacheToolsList: false,
            setupTimeoutMs: FIRST_PARTY_MCP_SETUP_TIMEOUT_MS,
          },
        ]),
    ...existing,
  ];
}

/**
 * The sandbox/external base URL of Opengeni's first-party MCP endpoint, as a
 * `{workspaceId}` template. Codemode and remote placements use this route.
 *
 * BINDING CONTRACT (`opengeniMcpUrl`):
 *   - STANDALONE (unset): falls back to the loopback default.
 *   - EMBEDDED / MOUNTED (must set): when Opengeni's API is mounted as a host
 *     sub-app under a prefix (e.g. `https://host/og/v1/...`), the loopback
 *     default is WRONG — the worker runs in the host process and `127.0.0.1:
 *     ${apiPort}` is not where the mounted, sandbox-routable MCP lives. The host
 *     MUST set `OPENGENI_MCP_URL` to the externally/sandbox-routable base (a
 *     `{workspaceId}` template, or a concrete base that gets re-scoped). This is
 *     the one binding a mounted embed cannot leave unset.
 */
export function firstPartyMcpBaseUrl(settings: Settings): string {
  return (
    settings.opengeniMcpUrl ??
    `http://127.0.0.1:${settings.apiPort}/v1/workspaces/{workspaceId}/mcp`
  );
}

/**
 * Worker-side first-party MCP base. It never inherits the public/tunnel URL:
 * an operator may intentionally expose that route to Modal or a Connected
 * Machine, while the worker should still use loopback or cluster service DNS.
 */
export function firstPartyMcpInternalBaseUrl(settings: Settings): string {
  return (
    settings.opengeniMcpInternalUrl ??
    `http://127.0.0.1:${settings.apiPort}/v1/workspaces/{workspaceId}/mcp`
  );
}

function scopedFirstPartyMcpUrl(raw: string, workspaceId: string): string {
  if (raw.includes("{workspaceId}")) {
    return raw.replaceAll("{workspaceId}", workspaceId);
  }
  const url = new URL(raw);
  url.pathname = `/v1/workspaces/${workspaceId}/mcp`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function firstPartyMcpWorkspaceUrl(settings: Settings, workspaceId: string): string {
  return scopedFirstPartyMcpUrl(firstPartyMcpBaseUrl(settings), workspaceId);
}

export function firstPartyMcpInternalWorkspaceUrl(settings: Settings, workspaceId: string): string {
  return scopedFirstPartyMcpUrl(firstPartyMcpInternalBaseUrl(settings), workspaceId);
}

export function codemodeWorkspaceUrl(settings: Settings, workspaceId: string): string {
  if (settings.opengeniMcpUrl) {
    const url = new URL(firstPartyMcpWorkspaceUrl(settings, workspaceId));
    if (!url.pathname.endsWith("/mcp")) {
      throw new Error("First-party MCP URL cannot be projected to the Codemode endpoint");
    }
    url.pathname = `${url.pathname.slice(0, -4)}/codemode`;
    return url.toString();
  }

  // Codemode executes inside the selected placement, not beside the worker.
  // Local Docker reaches the host through Docker's canonical host alias; an
  // in-process local sandbox uses loopback; remote managed providers use the
  // deployment's public origin. `OPENGENI_MCP_URL` above remains the explicit
  // escape hatch for mounted deployments and local remote-provider tunnels.
  const executionOrigin =
    settings.sandboxBackend === "docker"
      ? `http://host.docker.internal:${settings.apiPort}`
      : settings.sandboxBackend === "local"
        ? `http://127.0.0.1:${settings.apiPort}`
        : (settings.publicBaseUrl ?? `http://127.0.0.1:${settings.apiPort}`);
  const url = new URL(executionOrigin);
  url.pathname = `${url.pathname.replace(/\/+$/u, "")}/v1/workspaces/${workspaceId}/codemode`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function firstPartyMcpServerUrl(settings: Settings): string {
  return firstPartyMcpBaseUrl(settings);
}

function firstPartyDocumentsMcpServerUrl(mcpUrl: string): string {
  return `${mcpUrl.replace(/\/+$/, "")}/docs`;
}

function firstPartyFilesMcpServerUrl(mcpUrl: string): string {
  return `${mcpUrl.replace(/\/+$/, "")}/files`;
}

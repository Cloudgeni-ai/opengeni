import { CapabilityCatalogItem } from "@opengeni/contracts";
import { errorMessage, shortTextHash } from "@opengeni/contracts/values";
import { mcpServerIdForCapability } from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { slugify } from "./catalog-values";

export const officialMcpRegistryUrl = "https://registry.modelcontextprotocol.io";

const mcpRegistryFetchTimeoutMs = 15000;

const mcpRegistryMaxPages = 3;

export async function discoverMcpRegistryCapabilities(input: {
  query?: string;
  limit?: number;
  /**
   * False when the deployment turned public registry search off
   * (OPENGENI_MCP_REGISTRY_DISCOVERY_ENABLED=false): the search finds nothing
   * and the registry is never contacted.
   */
  enabled?: boolean;
  fetchImpl?: McpRegistryFetch;
  timeoutMs?: number;
}): Promise<CapabilityCatalogItem[]> {
  if (input.enabled === false) {
    return [];
  }
  const query = (input.query ?? "").trim().toLowerCase();
  const limit = Math.min(100, Math.max(1, Math.floor(input.limit ?? 50)));
  const items: CapabilityCatalogItem[] = [];
  const seen = new Set<string>();
  const fetchOptions: { fetchImpl?: McpRegistryFetch; timeoutMs?: number } = {};
  if (input.fetchImpl) {
    fetchOptions.fetchImpl = input.fetchImpl;
  }
  if (input.timeoutMs !== undefined) {
    fetchOptions.timeoutMs = input.timeoutMs;
  }
  let cursor: string | undefined;
  let pages = 0;

  while (items.length < limit && pages < mcpRegistryMaxPages) {
    pages += 1;
    const url = new URL("/v0.1/servers", officialMcpRegistryUrl);
    url.searchParams.set("limit", String(limit));
    url.searchParams.set("version", "latest");
    if (query) {
      url.searchParams.set("search", query);
    }
    if (cursor) {
      url.searchParams.set("cursor", cursor);
    }
    const page = await fetchMcpRegistryPage(url, fetchOptions);
    for (const entry of page.servers ?? []) {
      const item = mcpRegistryEntryToCatalogItem(entry);
      if (!item || seen.has(item.id)) {
        continue;
      }
      seen.add(item.id);
      items.push(item);
      if (items.length >= limit) {
        break;
      }
    }
    cursor = typeof page.metadata?.nextCursor === "string" ? page.metadata.nextCursor : undefined;
    // Return usable results promptly rather than fetching more pages merely
    // to fill the requested limit. The registry already applies the search.
    if (items.length > 0 || !cursor) {
      break;
    }
  }

  return items;
}

type McpRegistryFetch = (input: URL, init?: RequestInit) => Promise<Response>;

async function fetchMcpRegistryPage(
  url: URL,
  options: {
    fetchImpl?: McpRegistryFetch;
    timeoutMs?: number;
  } = {},
): Promise<McpRegistryPage> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? mcpRegistryFetchTimeoutMs,
  );
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    if (!response.ok) {
      throw new HTTPException(502, {
        message: `MCP registry returned ${response.status}`,
      });
    }
    return (await response.json()) as McpRegistryPage;
  } catch (error) {
    if (error instanceof HTTPException) {
      throw error;
    }
    if (error instanceof Error && error.name === "AbortError") {
      throw new HTTPException(504, {
        message: "MCP registry request timed out",
      });
    }
    throw new HTTPException(502, {
      message: `MCP registry request failed: ${errorMessage(error)}`,
    });
  } finally {
    clearTimeout(timeout);
  }
}

function publicRegistryCapabilityId(name: string, version: string, endpointUrl: string): string {
  return `mcp-registry:${slugify(name)}-${shortTextHash(`${name}:${version}:${endpointUrl}`)}`;
}

type McpRegistryPage = {
  servers?: McpRegistryEntry[];
  metadata?: {
    nextCursor?: string;
  };
};

type McpRegistryEntry = {
  server?: {
    name?: string;
    title?: string;
    description?: string;
    version?: string;
    websiteUrl?: string;
    repository?: {
      url?: string;
    };
    remotes?: Array<{
      type?: string;
      url?: string;
      headers?: Array<{
        name?: string;
        description?: string;
        isRequired?: boolean;
        isSecret?: boolean;
      }>;
    }>;
    packages?: unknown[];
  };
  _meta?: {
    "io.modelcontextprotocol.registry/official"?: {
      status?: string;
      isLatest?: boolean;
      updatedAt?: string;
    };
  };
};

type McpRegistryRemote = NonNullable<NonNullable<McpRegistryEntry["server"]>["remotes"]>[number];

function mcpRegistryEntryToCatalogItem(entry: McpRegistryEntry): CapabilityCatalogItem | null {
  const server = entry.server;
  if (!server?.name) {
    return null;
  }
  const official = entry._meta?.["io.modelcontextprotocol.registry/official"];
  if (official?.status && official.status !== "active") {
    return null;
  }
  if (official?.isLatest === false) {
    return null;
  }
  const remote = server.remotes?.find(
    (candidate) => candidate.type === "streamable-http" && candidate.url,
  );
  const endpointUrl = validUrl(remote?.url);
  if (!remote || !endpointUrl) {
    return null;
  }
  const version = server.version ?? "latest";
  const id = publicRegistryCapabilityId(server.name, version, endpointUrl);
  const homepageUrl = validUrl(server.websiteUrl) ?? validUrl(server.repository?.url);
  const requiredHeaders = requiredRemoteHeaders(remote);
  const mcpServerId = mcpServerIdForCapability(id, {});
  return CapabilityCatalogItem.parse({
    id,
    kind: "mcp",
    source: "public_registry",
    name: server.title || server.name,
    description: server.description ?? null,
    category: "public-mcp",
    tags: [
      "mcp",
      "public",
      "registry",
      ...(requiredHeaders.length ? ["requires-credentials"] : []),
    ],
    homepageUrl,
    endpointUrl,
    installUrl: homepageUrl,
    authModel: requiredHeaders.length ? "credential_ref" : null,
    tools: [{ kind: "mcp", id: mcpServerId }],
    runtime: {
      available: true,
      mcpServerId,
      transport: "streamable-http",
      notes:
        requiredHeaders.length === 0
          ? "Remote MCP server from the official MCP Registry."
          : `This MCP requires credential header(s) ${requiredHeaders.join(", ")} supplied in the enable request.`,
    },
    metadata: {
      registry: "official_mcp_registry",
      registryName: server.name,
      version,
      updatedAt: official?.updatedAt,
      packages: server.packages ?? [],
      requiredHeaders,
    },
  });
}

function requiredRemoteHeaders(remote: McpRegistryRemote): string[] {
  return (remote.headers ?? [])
    .filter((header) => header.name && header.isRequired !== false)
    .map((header) => header.name!.trim())
    .filter(Boolean);
}

function validUrl(value: string | undefined): string | null {
  if (!value) {
    return null;
  }
  try {
    return new URL(value).toString();
  } catch {
    return null;
  }
}

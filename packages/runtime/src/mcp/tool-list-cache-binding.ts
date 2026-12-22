import type { Settings } from "@opengeni/config";
import { digestCanonicalJson } from "@opengeni/tool-gateway";
import {
  type McpToolListCache,
  type McpToolListCredentialRecorder,
  mcpToolListCacheKey,
} from "../mcp-tool-list-cache";
import type { PrepareToolsOptions } from "../tools/prepare-tools-options";

export type McpToolListCacheBinding = {
  cache: McpToolListCache;
  recorder: McpToolListCredentialRecorder;
  /** The cache key for a listing made with this credential, or null for no caching. */
  key: (credentialDigest: string) => string | null;
  onLookup?: (outcome: "hit" | "miss") => void;
};

export function mcpToolListCacheBinding(
  cache: McpToolListCache,
  recorder: McpToolListCredentialRecorder,
  config: Settings["mcpServers"][number],
  url: string,
  options: PrepareToolsOptions,
  resolvedMcpConnectionIds: ReadonlyMap<string, string>,
): McpToolListCacheBinding {
  let configDigest: string | null;
  try {
    configDigest = digestCanonicalJson(config);
  } catch {
    configDigest = null;
  }
  return {
    cache,
    recorder,
    key: (credentialDigest) => {
      if (!options.workspaceId || configDigest === null) return null;
      // A connection-backed server is keyed by the connection the broker
      // resolved for this turn; before that is known nothing is cached.
      const connectionId = config.connectionRef
        ? (resolvedMcpConnectionIds.get(config.id) ?? null)
        : null;
      if (config.connectionRef && connectionId === null) return null;
      return mcpToolListCacheKey({
        workspaceId: options.workspaceId,
        subjectId: JSON.stringify([
          options.credentialSubjectId ?? null,
          options.initiatingHumanSubjectId ?? null,
          options.initiatingHumanExternalIdentity ?? null,
        ]),
        serverId: config.id,
        url,
        configDigest,
        connectionId,
        credentialDigest,
      });
    },
    ...(options.onMcpToolListCacheLookup ? { onLookup: options.onMcpToolListCacheLookup } : {}),
  };
}

export const MCP_TOOL_LIST_CACHE_METHODS: readonly string[] = [
  "initialize",
  "server/discover",
  "tools/list",
];

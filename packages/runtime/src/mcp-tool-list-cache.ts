import { createHash } from "node:crypto";
import { isSharedJson, sharedJson } from "@opengeni/tool-gateway";

/**
 * Remote MCP tool lists kept across turns in this worker process.
 *
 * A remote server's tools/list can take seconds (some list hundreds of tools
 * over several serial pages), and every turn listed every connector again.
 * An entry is found only by the exact key it was stored under: the workspace,
 * the credential subject, the server's configuration and URL, and a digest of
 * the credential the listing was made with. So a list never crosses a tenant,
 * person, connection, credential or configuration: any change makes a new key,
 * which misses and lists live.
 *
 * An entry is served as is while it is fresh. Older than `refreshAfterMs`, it
 * is still served and the caller refreshes it in the background over its own
 * live connection. Older than `maxAgeMs`, it is gone and the caller lists live.
 * Every read returns the one stored list, deeply frozen: turns hold it for as
 * long as they run, and none can change what another reads. Its tools are the
 * process's shared ones (`sharedJson`), so a refresh that finds the same tools
 * leaves the turns before and after it holding the same objects.
 */
export type McpToolListCacheOptions = {
  refreshAfterMs: number;
  maxAgeMs: number;
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
  now?: () => number;
};

export const MCP_TOOL_LIST_CACHE_DEFAULTS: McpToolListCacheOptions = {
  refreshAfterMs: 60_000,
  maxAgeMs: 10 * 60_000,
  maxEntries: 256,
  maxEntryBytes: 8 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
};

type Entry = {
  tools: readonly unknown[];
  bytes: number;
  storedAt: number;
  refreshing: boolean;
};

export type McpToolListCacheHit = {
  tools: readonly unknown[];
  /** Past `refreshAfterMs`: serve it, and refresh it in the background. */
  refreshDue: boolean;
};

export class McpToolListCache {
  private readonly entries = new Map<string, Entry>();
  private totalBytes = 0;
  private readonly options: McpToolListCacheOptions;

  constructor(options: Partial<McpToolListCacheOptions> = {}) {
    this.options = { ...MCP_TOOL_LIST_CACHE_DEFAULTS, ...options };
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  get size(): number {
    return this.entries.size;
  }

  /** The list stored under exactly this key, or null. */
  get(key: string): McpToolListCacheHit | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    const age = this.now() - entry.storedAt;
    if (age < 0 || age >= this.options.maxAgeMs) {
      this.delete(key);
      return null;
    }
    // Most recently used last, so eviction drops the least recently used.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return {
      tools: entry.tools,
      refreshDue: age >= this.options.refreshAfterMs && !entry.refreshing,
    };
  }

  /** Store the list a live tools/list returned, never the caller's own objects. Too large a list is not kept. */
  set(key: string, tools: readonly unknown[]): void {
    let bytes: number;
    let copy: readonly unknown[];
    try {
      bytes = Buffer.byteLength(JSON.stringify(tools), "utf8");
      copy = Object.freeze(
        tools.map((tool) => {
          const shared = sharedJson(tool);
          return isSharedJson(shared) ? shared : frozenCopy(tool);
        }),
      );
    } catch {
      this.delete(key);
      return;
    }
    this.delete(key);
    if (bytes > this.options.maxEntryBytes) return;
    this.entries.set(key, { tools: copy, bytes, storedAt: this.now(), refreshing: false });
    this.totalBytes += bytes;
    while (
      this.entries.size > this.options.maxEntries ||
      this.totalBytes > this.options.maxTotalBytes
    ) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.delete(oldest.value);
    }
  }

  /**
   * Claim the background refresh of a due entry. Only one refresh of a key
   * runs at a time; false when the entry is gone or already refreshing.
   */
  beginRefresh(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry || entry.refreshing) return false;
    entry.refreshing = true;
    return true;
  }

  /** Release a refresh claim that did not store a new list (it keeps its expiry). */
  endRefresh(key: string): void {
    const entry = this.entries.get(key);
    if (entry) entry.refreshing = false;
  }

  delete(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.totalBytes -= entry.bytes;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

/** The worker process's shared cache. */
export const processMcpToolListCache = new McpToolListCache();

/**
 * Request headers that change per request or per MCP session, not per
 * credential. The protocol version is sent only after initialize, so the
 * setup request and the listing it keys must both leave it out.
 * `mcp-method`, `mcp-name` and `mcp-param-*` (protocol 2026-07-28) mirror the
 * request body, so they differ between initialize and tools/list.
 */
const VOLATILE_HEADERS = new Set([
  "mcp-session-id",
  "mcp-protocol-version",
  "mcp-method",
  "mcp-name",
  "last-event-id",
  "content-length",
  "traceparent",
  "tracestate",
  "baggage",
]);
const VOLATILE_HEADER_PREFIXES = ["mcp-param-"];

function isVolatileHeader(name: string): boolean {
  return (
    VOLATILE_HEADERS.has(name) || VOLATILE_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

/**
 * One digest of every header a request carried, credentials included, except
 * per-request and per-session ones. Two requests with the same digest were
 * sent with the same credential and configuration.
 */
export function mcpRequestCredentialDigest(headers: HeadersInit | undefined): string {
  const normalized = [...new Headers(headers ?? {}).entries()]
    .filter(([name]) => !isVolatileHeader(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

export type McpToolListCacheKeyParts = {
  workspaceId: string;
  /** The person or service whose credentials this turn uses; null for none. */
  subjectId: string | null;
  serverId: string;
  url: string;
  /** Digest of the server's whole configuration entry. */
  configDigest: string;
  /** The connection the broker resolved for this server, when it has one. */
  connectionId: string | null;
  /** mcpRequestCredentialDigest of the request the listing is keyed by. */
  credentialDigest: string;
};

export function mcpToolListCacheKey(parts: McpToolListCacheKeyParts): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        1,
        parts.workspaceId,
        parts.subjectId,
        parts.serverId,
        parts.url,
        parts.configDigest,
        parts.connectionId,
        parts.credentialDigest,
      ]),
    )
    .digest("hex");
}

/**
 * What one turn's remote server knows about its own setup requests, recorded
 * by its transport. `setup` is the credential of the latest initialize; a
 * listing is kept only when every page went out with one credential, and is
 * keyed by that credential. Setup is initialize, or server/discover for a server
 * on the stateless protocol.
 */
export class McpToolListCredentialRecorder {
  setupCredentialDigest: string | null = null;
  private listCredentialDigests = new Set<string>();
  private listing = 0;

  record(method: string | undefined, credentialDigest: string): void {
    if (method === "initialize" || method === "server/discover") {
      this.setupCredentialDigest = credentialDigest;
    } else if (method === "tools/list" && this.listing > 0)
      this.listCredentialDigests.add(credentialDigest);
  }

  /** Track the pages of one listing; returns the credential all its pages used, or null. */
  async track<T>(list: () => Promise<T>): Promise<{ value: T; credentialDigest: string | null }> {
    this.listing += 1;
    if (this.listing === 1) this.listCredentialDigests = new Set();
    try {
      const value = await list();
      const digests = [...this.listCredentialDigests];
      return { value, credentialDigest: digests.length === 1 ? digests[0]! : null };
    } finally {
      this.listing -= 1;
    }
  }
}

function frozenCopy(value: unknown): unknown {
  return deepFreeze(structuredClone(value));
}

function deepFreeze(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

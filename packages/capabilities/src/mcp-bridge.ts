import type { MCPServer } from "@openai/agents";

export const LOCAL_MCP_BRIDGE_CONTRACT_VERSION = 1 as const;

export type LocalMcpBridgeAuthority = "connection" | "host" | "none";
export type LocalMcpBridgeToolSurface = "static_reviewed" | "remote_with_reviewed_extensions";

export type LocalMcpBridgeDestination = Readonly<{
  origin: string;
  pathPrefix: string;
}>;

/**
 * Secret-free description of an in-process provider-to-MCP adapter.
 *
 * This is observability and registration metadata, not authorization. The
 * adapter must still revalidate its named authority before each physical
 * provider request and keep credentials outside tool results and schemas.
 */
export type LocalMcpBridgeDescriptor = Readonly<{
  contractVersion: typeof LOCAL_MCP_BRIDGE_CONTRACT_VERSION;
  adapterId: string;
  providerId: string;
  catalogIdentity: string;
  transport: "in_process";
  authority: LocalMcpBridgeAuthority;
  toolSurface: LocalMcpBridgeToolSurface;
  mutationReplay: "safe_reads_only";
  destinations: readonly LocalMcpBridgeDestination[];
}>;

export type LocalMcpBridgeMissingAccess = "can_allow" | "fixed";

export interface LocalMcpBridgeServer extends MCPServer {
  readonly bridge: LocalMcpBridgeDescriptor;
  /** Read-only provider facts for an exact pending action; never grants approval. */
  reviewContext?: (
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<Partial<import("@opengeni/contracts").ToolReviewContext>>;
  /**
   * Reads what an approved call reaches again, right before it runs. Called
   * only for a review whose `affected.sha256` this bridge saved.
   */
  confirmReviewed?: (
    toolName: string,
    args: Record<string, unknown>,
    reviewed: import("@opengeni/contracts").ToolReviewContext,
  ) => Promise<"unchanged" | "changed" | "unread">;
  /**
   * For a bridge that passes a remote server's tools through
   * (`remote_with_reviewed_extensions`): true for a tool this bridge defines
   * itself, so its listed annotations are Opengeni's rather than the remote's.
   */
  definesTool?: (toolName: string) => boolean;
  /**
   * Whether the account, by the grants last read for it, lacks access this
   * tool needs: `can_allow` when the person can still give it, `fixed` when
   * the account's access can't be extended. Undefined when nothing is known to
   * be missing. Never contacts the provider; the bridge still decides each call.
   */
  missingToolAccess?: (toolName: string) => LocalMcpBridgeMissingAccess | undefined;
  /**
   * Optional model-visible copy of one exact result of a freshly executed call.
   * Only the model caller receives the returned value; Codemode and the spill
   * file keep the exact result. It must be pure and deterministic, return the
   * input unchanged for any result shape it does not recognize, and never add
   * facts that the exact result lacks.
   *
   * `budget.maxTextBytes` is the model's textual tool-output budget (UTF-8
   * bytes) after which the generic model-output truncation would cut the
   * middle of the result; a projection should aim to fit inside it.
   */
  projectModelToolResult?: (
    toolName: string,
    result: import("@opengeni/contracts").AttemptToolResult,
    budget: { readonly maxTextBytes: number },
  ) => import("@opengeni/contracts").AttemptToolResult;
}

export interface LocalMcpBridgeAdapter<TConfig, TContext> {
  readonly adapterId: string;
  matches(config: TConfig): boolean;
  create(config: TConfig, context: TContext): LocalMcpBridgeServer;
  /**
   * For a bridge that gates its tools on the account's recorded grants: the
   * access a tool needs that `grantedScopes` lacks, or null when they are
   * enough. Read without contacting the provider; the bridge still decides
   * every call.
   */
  toolScopeNeed?(toolName: string, grantedScopes: readonly string[]): readonly string[] | null;
}

/**
 * The access a tool of the one bridge matching `config` needs beyond
 * `grantedScopes`, or null when nothing is missing, no bridge matches or the
 * bridge does not gate on grants.
 */
export function localMcpBridgeToolScopeNeed<TConfig, TContext>(
  adapters: readonly LocalMcpBridgeAdapter<TConfig, TContext>[],
  config: TConfig,
  toolName: string,
  grantedScopes: readonly string[],
): readonly string[] | null {
  const matches = adapters.filter((adapter) => adapter.matches(config));
  if (matches.length !== 1) return null;
  return matches[0]!.toolScopeNeed?.(toolName, grantedScopes) ?? null;
}

export function defineLocalMcpBridgeDescriptor(
  input: Omit<LocalMcpBridgeDescriptor, "contractVersion" | "transport">,
): LocalMcpBridgeDescriptor {
  const adapterId = boundedIdentity(input.adapterId, "adapterId");
  const providerId = boundedIdentity(input.providerId, "providerId");
  const catalogIdentity = boundedIdentity(input.catalogIdentity, "catalogIdentity", 512);
  if (input.destinations.length === 0 || input.destinations.length > 32) {
    throw new Error("Local MCP bridge must declare 1-32 provider destinations");
  }
  const destinations = input.destinations.map((destination) => {
    const url = new URL(destination.origin);
    if (url.protocol !== "https:" || url.origin !== destination.origin) {
      throw new Error("Local MCP bridge destinations must be exact HTTPS origins");
    }
    if (
      !destination.pathPrefix.startsWith("/") ||
      destination.pathPrefix.includes("\\") ||
      destination.pathPrefix.includes("?") ||
      destination.pathPrefix.includes("#") ||
      new URL(destination.pathPrefix, url.origin).pathname !== destination.pathPrefix
    ) {
      throw new Error("Local MCP bridge destination pathPrefix must be an absolute URL path");
    }
    return Object.freeze({ origin: url.origin, pathPrefix: destination.pathPrefix });
  });
  return Object.freeze({
    contractVersion: LOCAL_MCP_BRIDGE_CONTRACT_VERSION,
    adapterId,
    providerId,
    catalogIdentity,
    transport: "in_process",
    authority: input.authority,
    toolSurface: input.toolSurface,
    mutationReplay: input.mutationReplay,
    destinations: Object.freeze(destinations),
  });
}

export function isLocalMcpBridgeServer(server: MCPServer): server is LocalMcpBridgeServer {
  const bridge = (server as Partial<LocalMcpBridgeServer>).bridge;
  return (
    bridge?.contractVersion === LOCAL_MCP_BRIDGE_CONTRACT_VERSION &&
    bridge.transport === "in_process"
  );
}

/**
 * Select exactly one adapter for a runtime catalog row. Ambiguous matches fail
 * closed so adding a bridge cannot silently replace another provider route.
 */
export function createLocalMcpBridgeFromAdapters<TConfig, TContext>(
  adapters: readonly LocalMcpBridgeAdapter<TConfig, TContext>[],
  config: TConfig,
  context: TContext,
): LocalMcpBridgeServer | null {
  const matches = adapters.filter((adapter) => adapter.matches(config));
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    throw new Error(
      `Multiple local MCP bridge adapters matched: ${matches.map((entry) => entry.adapterId).join(", ")}`,
    );
  }
  const adapter = matches[0]!;
  const server = adapter.create(config, context);
  if (server.bridge.adapterId !== adapter.adapterId) {
    throw new Error(`Local MCP bridge adapter ${adapter.adapterId} returned mismatched metadata`);
  }
  return server;
}

function boundedIdentity(value: string, name: string, max = 128): string {
  if (value.length === 0 || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`Local MCP bridge ${name} is invalid`);
  }
  return value;
}

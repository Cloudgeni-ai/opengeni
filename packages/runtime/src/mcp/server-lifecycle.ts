import { type MCPServer, connectMcpServers } from "@openai/agents";
import type { Settings } from "@opengeni/config";
import type { LocalMcpBridgeMissingAccess } from "@opengeni/capabilities";
import type {
  McpAccountRouteLabel,
  ToolDisplayMetadata,
  ToolReviewContext,
} from "@opengeni/contracts";
import type { McpAccountParameterChoiceError } from "../mcp-account-parameters";
import type { McpToolReference } from "../mcp-model-tool-name";
import {
  MCP_MAX_CONCURRENT_SERVER_OPERATIONS,
  assertMcpServerSelectionWithinBounds,
} from "../mcp-network";
import type { ToolReviewReadOptions } from "../tool-review-current-values";
import type { RuntimeMcpTool } from "./connection-credentials";
import {
  MCP_SDK_LIFECYCLE_NAME,
  type McpLifecycleAwareServer,
  type McpLifecyclePhase,
} from "./lifecycle-errors";
import { PrefixedMcpServer } from "./prefixed-mcp-server";
import { safeMcpServerIdentity } from "./setup-errors";
import { attributeMcpSetupFailure, markCustomerMcpServerFailure } from "./transport-errors";

type ConnectedMcpServerBatch = Awaited<ReturnType<typeof connectMcpServers>>;

export type ConnectedMcpServerBatches = {
  active: MCPServer[];
  failed: MCPServer[];
  errors: ReadonlyMap<MCPServer, Error>;
  close: () => Promise<void>;
};

/**
 * Connect SDK-managed MCP servers concurrently, at most
 * MCP_MAX_CONCURRENT_SERVER_OPERATIONS at a time. Each server runs the SDK's
 * awaited single-server path, so the turn's wall time is the slowest server
 * rather than the sum of every handshake. Results keep the input order. A
 * strict failure stops scheduling more servers, closes every server that did
 * connect, and rethrows the failure of the earliest failing server.
 */
export async function connectMcpServersInBatches(
  servers: MCPServer[],
  options: { strict: boolean; connectTimeoutMs?: number },
): Promise<ConnectedMcpServerBatches> {
  assertMcpServerSelectionWithinBounds(servers);
  const connectedByIndex = new Array<ConnectedMcpServerBatch | undefined>(servers.length);
  const failures: Array<{ index: number; error: Error }> = [];
  let nextIndex = 0;
  const connectNext = async (): Promise<void> => {
    while (failures.length === 0) {
      const index = nextIndex;
      if (index >= servers.length) return;
      nextIndex += 1;
      const server = servers[index]!;
      try {
        connectedByIndex[index] = await connectMcpServers([server], {
          ...(options.connectTimeoutMs === undefined
            ? {}
            : { connectTimeoutMs: options.connectTimeoutMs }),
          // Concurrency is owned here, one awaited server per slot. The Agents
          // SDK parallel path additionally starts a detached `void drain()`
          // task; a best-effort server rejection can escape that task as a
          // process-level unhandled rejection even though the session records
          // and degrades the failed server.
          connectInParallel: false,
          strict: options.strict,
        });
      } catch (error) {
        const sdkError = error instanceof Error ? error : new Error(String(error));
        const failure = unwrapMcpLifecycleErrorFromServers([server], sdkError, "connect");
        // One server per slot, so this failure is that server's even when the
        // SDK raised it outside the server's connect (its outer timeout).
        if (server instanceof PrefixedMcpServer && server.serverOrigin === "customer") {
          markCustomerMcpServerFailure(failure);
        }
        failures.push({ index, error: failure });
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(MCP_MAX_CONCURRENT_SERVER_OPERATIONS, servers.length) }, () =>
      connectNext(),
    ),
  );
  const batches = connectedByIndex.filter(
    (batch): batch is ConnectedMcpServerBatch => batch !== undefined,
  );
  if (failures.length > 0) {
    await closeMcpServerBatches(batches).catch(() => undefined);
    failures.sort((left, right) => left.index - right.index);
    attributeMcpSetupFailure(
      failures[0]!.error,
      failures.map((failure) => failure.error),
    );
    throw failures[0]!.error;
  }

  const errors = new Map<MCPServer, Error>();
  for (const batch of batches) {
    for (const [server, error] of batch.errors) {
      errors.set(server, unwrapMcpLifecycleError(server, error, "connect") ?? error);
    }
  }
  return {
    active: batches.flatMap((batch) => batch.active),
    failed: batches.flatMap((batch) => batch.failed),
    errors,
    close: async () => {
      await closeMcpServerBatches(batches);
    },
  };
}

async function closeMcpServerBatches(batches: ConnectedMcpServerBatch[]): Promise<void> {
  let firstError: unknown;
  for (const batch of [...batches].reverse()) {
    try {
      await batch.close();
    } catch (error) {
      firstError ??= error;
    }
    for (const [server, error] of batch.errors) {
      firstError ??= unwrapMcpLifecycleError(server, error, "close");
    }
  }
  if (firstError !== undefined) throw firstError;
}

function unwrapMcpLifecycleError(
  server: MCPServer,
  error: Error,
  phase: McpLifecyclePhase,
): Error | undefined {
  return (server as McpLifecycleAwareServer).unwrapLifecycleError?.(error, phase);
}

function unwrapMcpLifecycleErrorFromServers(
  servers: MCPServer[],
  error: Error,
  phase: McpLifecyclePhase,
): Error {
  for (const server of servers) {
    const exact = unwrapMcpLifecycleError(server, error, phase);
    if (exact) return exact;
  }
  return error;
}

/**
 * One attempt-local SDK projection whose physical MCP server is still being
 * prepared. It exposes no tools until listTools is actually requested; then it
 * joins the one shared preparation promise and delegates every operation to the
 * exact prepared server. The handle owns cleanup, so proxy close is a no-op.
 */
export class DeferredPreparedMcpServer implements MCPServer {
  readonly cacheToolsList = false;
  readonly deferredPreparation = true;
  readonly name: string;
  private readonly listedModelNames = new Set<string>();
  private preparedTarget: PrefixedMcpServer | null = null;

  constructor(
    readonly registryId: string,
    private readonly isPrepared: () => boolean,
    private readonly resolveTarget: () => Promise<MCPServer | null>,
  ) {
    this.name = `${MCP_SDK_LIFECYCLE_NAME}:deferred:${safeMcpServerIdentity(registryId)}`;
  }

  readonly toolMetaResolver: NonNullable<MCPServer["toolMetaResolver"]> = async (context) => {
    const target = await this.resolveTarget();
    return await target?.toolMetaResolver?.(context);
  };

  readonly customDataExtractor: NonNullable<MCPServer["customDataExtractor"]> = async (context) => {
    const target = await this.resolveTarget();
    return await target?.customDataExtractor?.(context);
  };

  async connect(): Promise<void> {
    // The preparation owner starts the physical connection; merely exposing
    // this provisional server must not start it before provider dispatch.
  }

  async close(): Promise<void> {
    // PreparedAgentTools.close owns the physical server exactly once.
  }

  async listTools(): Promise<RuntimeMcpTool[]> {
    if (!this.isPrepared()) return [];
    const target = await this.resolveTarget();
    const tools = target ? ((await target.listTools()) as RuntimeMcpTool[]) : [];
    this.preparedTarget = target instanceof PrefixedMcpServer ? target : null;
    this.listedModelNames.clear();
    for (const tool of tools) this.listedModelNames.add(tool.name);
    return tools;
  }

  modelToolNames(): Iterable<string> {
    return this.listedModelNames.values();
  }

  toolDisplayMetadata(name: string): ToolDisplayMetadata | undefined {
    return this.preparedTarget?.toolDisplayMetadata(name);
  }

  toolReference(name: string): McpToolReference | undefined {
    return this.preparedTarget?.toolReference(name);
  }

  /** Whether the listed tool the model calls `modelName` says it only reads. */
  modelToolOnlyReads(modelName: string): boolean {
    return this.preparedTarget?.modelToolOnlyReads(modelName) === true;
  }

  /** The connected account this server reaches, once prepared. */
  connectedAccountRoute(): McpAccountRouteLabel | undefined {
    return this.preparedTarget?.connectedAccountRoute();
  }

  missingToolAccess(modelName: string): LocalMcpBridgeMissingAccess | undefined {
    return this.preparedTarget?.missingToolAccess(modelName);
  }

  async reviewContext(
    toolName: string,
    args: Record<string, unknown>,
    options?: ToolReviewReadOptions,
  ) {
    return (await this.preparedTarget?.reviewContext(toolName, args, options)) ?? {};
  }

  async confirmReviewed(
    toolName: string,
    args: Record<string, unknown>,
    reviewed: ToolReviewContext,
  ): Promise<"unchanged" | "changed" | "unread"> {
    return (await this.preparedTarget?.confirmReviewed(toolName, args, reviewed)) ?? "unread";
  }

  async accountParameterChoice(
    toolName: string,
    args: unknown,
  ): Promise<McpAccountParameterChoiceError | undefined> {
    return await this.preparedTarget?.accountParameterChoice(toolName, args);
  }

  async admitModelArguments(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    return await this.preparedTarget?.admitModelArguments(toolName, args);
  }

  ownsModelTool(toolName: string): boolean {
    return this.listedModelNames.has(toolName);
  }

  async unprefixedToolName(name: string): Promise<string> {
    const target = await this.requiredTarget();
    if (!(target instanceof PrefixedMcpServer)) throw new Error("Unknown prepared MCP identity");
    return target.unprefixedToolName(name);
  }

  /** Only meaningful after listTools (see PrefixedMcpServer.bridgeListsOnlyReads). */
  bridgeListsOnlyReads(toolName: string): boolean {
    return this.preparedTarget?.bridgeListsOnlyReads(toolName) ?? false;
  }

  /** Only meaningful after listTools; an unprepared server owns no first-party tool. */
  isFirstPartyCatalog(): boolean {
    return this.preparedTarget?.isFirstPartyCatalog() ?? false;
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
    options?: { signal?: AbortSignal },
  ): Promise<any> {
    const target = await this.requiredTarget();
    return await target.callTool(toolName, args, meta, options);
  }

  async callToolResult(
    toolName: string,
    args: Record<string, unknown> | null,
    meta?: Record<string, unknown> | null,
    options?: { signal?: AbortSignal },
  ): Promise<any> {
    const target = await this.requiredTarget();
    return target.callToolResult
      ? await target.callToolResult(toolName, args, meta, options)
      : { content: await target.callTool(toolName, args, meta, options) };
  }

  async invalidateToolsCache(): Promise<void> {
    const target = await this.resolveTarget();
    await target?.invalidateToolsCache();
  }

  deferModelToolSchemaAccounting(): void {
    // No deferred schema has entered provider context yet.
  }

  modelToolSchemasAreDeferred(): boolean {
    return true;
  }

  private async requiredTarget(): Promise<MCPServer> {
    const target = await this.resolveTarget();
    if (!target) {
      throw new Error(`MCP server ${this.registryId} is unavailable for this attempt`);
    }
    return target;
  }
}

/**
 * The bound for one server's setup requests (initialize, tools/list): its
 * setup timeout when it has one, else its call timeout. A long call timeout
 * (a server whose tools legitimately run for minutes) never stretches setup
 * against an unreachable server. Undefined keeps the client default.
 */
export function mcpSetupTimeoutMs(config: Settings["mcpServers"][number]): number | undefined {
  const timeoutMs = config.setupTimeoutMs ?? config.timeoutMs ?? 0;
  return timeoutMs > 0 ? timeoutMs : undefined;
}

/** Session-request options for the streamable HTTP client; tool calls keep `timeout`. */
export function mcpSessionTimeoutOptions(config: Settings["mcpServers"][number]): {
  clientSessionTimeoutSeconds?: number;
} {
  const timeoutMs = mcpSetupTimeoutMs(config);
  return timeoutMs === undefined
    ? {}
    : { clientSessionTimeoutSeconds: Math.ceil(timeoutMs / 1000) };
}

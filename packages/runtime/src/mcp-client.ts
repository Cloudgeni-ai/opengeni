import { AsyncLocalStorage } from "node:async_hooks";
import type { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { MCPServerStreamableHttp } from "@openai/agents";
import { sharedJson } from "@opengeni/tool-gateway";
import { McpToolListRepair } from "./mcp-list-repair";

type MCPServerStreamableHttpOptions = ConstructorParameters<typeof MCPServerStreamableHttp>[0];

const toolCallObservations = new AsyncLocalStorage<McpToolCallObservation>();

/** JSON-RPC's Invalid request. */
const INVALID_REQUEST = -32_600;

export class McpToolCallObservation {
  wireInvalidParams = false;
  /** The call was handed to the network at least once. */
  sent = false;
  /** The server answered that it did not run the call. */
  refused = false;
  readonly cleanups: Array<() => void> = [];

  run<T>(call: () => T): T {
    return toolCallObservations.run(this, call);
  }

  /** Whether the tool is known not to have run although its call failed with this error. */
  didNotRun(error: unknown): boolean {
    if (this.sent) return this.refused;
    // The client refuses a tool that only runs as a task before it sends anything.
    try {
      return (error as { code?: unknown } | null)?.code === INVALID_REQUEST;
    } catch {
      return false; // An error's own getter may throw.
    }
  }

  close(): void {
    for (const cleanup of this.cleanups.splice(0)) cleanup();
  }
}

/**
 * Servers built with the official TypeScript SDK before 1.21 check a tool's
 * answer after the tool has run, and refuse it with Invalid params, the code
 * they also use for wrong arguments. Only the text tells the two apart.
 */
const OUTPUT_REFUSED = /structured content/i;

/**
 * A remote server whose tools are the process's shared ones (`sharedJson`).
 * The SDK keeps the list it returned for as long as the turn runs, to check
 * later calls against it, so the entries of that very list are replaced.
 */
export class SharedToolsMcpServer extends MCPServerStreamableHttp {
  override async listTools(): ReturnType<MCPServerStreamableHttp["listTools"]> {
    const tools = await super.listTools();
    for (const [index, tool] of tools.entries()) tools[index] = sharedJson(tool);
    return tools;
  }
}

/**
 * MCP client protocol selection for streamable HTTP servers.
 *
 * Remote servers are reached through the MCP TypeScript SDK v2 client, which
 * speaks protocol revision 2026-07-28 and negotiates the era per server:
 * `auto` probes with `server/discover` and falls back to the 2025-era
 * `initialize` handshake when the server is a legacy one. Opengeni's own
 * first-party servers are known 2025-era servers, so they skip the probe and
 * keep their single-round-trip connect on the turn-start path.
 *
 * ChatGPT's apps server (codex_apps) also stays on the 2025 handshake: it
 * answers `server/discover`, but its `tools/list` result has no `resultType`,
 * so a 2026-07-28 client rejects every tool list and the turn silently runs
 * without any connected app.
 */
type McpClientModule = typeof import("@modelcontextprotocol/client");
let observedMcpClientModule: Promise<McpClientModule> | undefined;

function loadMcpClientModule(): Promise<McpClientModule> {
  return (observedMcpClientModule ??= import("@modelcontextprotocol/client").then((sdk) => {
    // The protocol's own answers for a request the server did not run.
    const refusals = new Set<number>([
      sdk.ProtocolErrorCode.ParseError,
      sdk.ProtocolErrorCode.InvalidRequest,
      sdk.ProtocolErrorCode.MethodNotFound,
      sdk.ProtocolErrorCode.InvalidParams,
      sdk.ProtocolErrorCode.MissingRequiredClientCapability,
      sdk.ProtocolErrorCode.UnsupportedProtocolVersion,
      sdk.ProtocolErrorCode.UrlElicitationRequired,
    ]);
    // The SDK uses Invalid params for local output-schema failures too, and
    // converts both into the same thrown error shape. Observe only a matching
    // response before the SDK handles it, without changing the message or error.
    class ObservedTransport extends sdk.StreamableHTTPClientTransport {
      private readonly toolCalls = new Map<string | number, McpToolCallObservation>();
      private readonly toolLists = new McpToolListRepair(sdk.isSpecType);

      override onmessage: NonNullable<StreamableHTTPClientTransport["onmessage"]> = (message) => {
        this.toolLists.received(message);
        if (!sdk.isJSONRPCErrorResponse(message) && !sdk.isJSONRPCResultResponse(message)) return;
        if (message.id === undefined || message.id === null) return;
        const observation = this.toolCalls.get(message.id);
        if (!observation) return;
        this.toolCalls.delete(message.id);
        const refusal =
          "error" in message && !OUTPUT_REFUSED.test(message.error.message)
            ? message.error.code
            : undefined;
        observation.wireInvalidParams = refusal === sdk.ProtocolErrorCode.InvalidParams;
        observation.refused = refusal !== undefined && refusals.has(refusal);
      };

      override async send(...args: Parameters<StreamableHTTPClientTransport["send"]>) {
        const [message] = args;
        this.toolLists.sent(message);
        const scope = toolCallObservations.getStore();
        if (
          !scope ||
          Array.isArray(message) ||
          !sdk.isJSONRPCRequest(message) ||
          message.method !== "tools/call"
        ) {
          return await super.send(...args);
        }
        const { id } = message;
        scope.wireInvalidParams = false;
        scope.refused = false;
        scope.sent = true;
        this.toolCalls.set(id, scope);
        scope.cleanups.push(() => {
          if (this.toolCalls.get(id) === scope) this.toolCalls.delete(id);
        });
        try {
          await super.send(...args);
        } catch (error) {
          // A 408 can also come from work that took too long.
          scope.refused =
            error instanceof sdk.InsufficientScopeError ||
            (error instanceof sdk.SdkHttpError &&
              error.status >= 400 &&
              error.status < 500 &&
              error.status !== 408);
          throw error;
        }
      }
    }
    return { ...sdk, StreamableHTTPClientTransport: ObservedTransport };
  }));
}

export function mcpStreamableHttpClientOptions(params: {
  firstParty: boolean;
  codexApps?: boolean;
}): Pick<MCPServerStreamableHttpOptions, "mcpClientModule" | "versionNegotiation"> {
  return {
    mcpClientModule: loadMcpClientModule,
    versionNegotiation: { mode: params.firstParty || params.codexApps ? "legacy" : "auto" },
  };
}

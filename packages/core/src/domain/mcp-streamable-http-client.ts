import {
  Client,
  type ClientCapabilities,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  isSpecType,
} from "@modelcontextprotocol/client";
import { McpToolListRepair } from "@opengeni/runtime/mcp-list-repair";
import { McpSentCredentials } from "@opengeni/runtime/mcp-sent-credentials";

export type McpStreamableHttpClient = Client;

export type McpStreamableHttpConnectInput = {
  url: string | URL;
  clientName: string;
  clientVersion: string;
  timeoutMs: number;
  requestInit?: RequestInit;
  fetch?: (url: string | URL, init?: RequestInit) => Promise<Response>;
  /** Client capabilities to advertise, such as protocol extensions. */
  capabilities?: ClientCapabilities;
  /**
   * `legacy` goes straight to the 2025-era `initialize` handshake, for a
   * server already known to be 2025-era, without the `server/discover` probe.
   */
  era?: "legacy";
  /**
   * What the server was sent, taken out of its errors. Pass one when `fetch`
   * adds credentials itself, or to say which headers are plain settings.
   */
  sentCredentials?: McpSentCredentials;
};

const sentByClient = new WeakMap<object, McpSentCredentials>();

/** What a client from this module has sent, to take out of an answer that is kept or shown. */
export function mcpClientSentCredentials(client: object): McpSentCredentials | undefined {
  return sentByClient.get(client);
}

/**
 * Connect an MCP client over streamable HTTP with protocol revision 2026-07-28
 * (MCP TypeScript SDK v2). The era is negotiated per server: `server/discover`
 * first, then the 2025-era `initialize` handshake for legacy servers. A legacy
 * server that answers the probe with a 5xx is retried with the plain 2025
 * handshake, so every server that connected before still connects.
 */
export async function connectMcpStreamableHttpClient(
  input: McpStreamableHttpConnectInput,
): Promise<McpStreamableHttpClient> {
  if (input.era === "legacy") {
    try {
      return await connectOnce(input, "legacy");
    } catch (error) {
      throw legacyMcpClientError(error);
    }
  }
  try {
    return await connectOnce(input, "auto");
  } catch (error) {
    if (!(SdkError.isInstance(error) && error.code === SdkErrorCode.EraNegotiationFailed)) {
      throw legacyMcpClientError(error);
    }
  }
  try {
    return await connectOnce(input, "legacy");
  } catch (error) {
    throw legacyMcpClientError(error);
  }
}

/**
 * A connected client that can be used many times before it is closed. A
 * server can answer the 2026-07-28 `server/discover` probe yet send 2025-era
 * results without the required `resultType`, so every result fails
 * validation. Such a server is a 2025-era server in practice: the session
 * reconnects it over the 2025 handshake once and runs `use` again instead of
 * losing its results; later uses go straight to the 2025-era client.
 */
export type McpStreamableHttpSession = {
  use<T>(use: (client: McpStreamableHttpClient) => Promise<T>): Promise<T>;
  /** The protocol era the session speaks now. */
  era(): "modern" | "legacy" | undefined;
  /**
   * Close the client. `terminate` first ends the server-side session with an
   * HTTP DELETE, as a client that no longer needs a session should.
   */
  close(options?: { terminate?: boolean }): Promise<void>;
};

export async function openMcpStreamableHttpSession(
  input: McpStreamableHttpConnectInput,
): Promise<McpStreamableHttpSession> {
  let client = await connectMcpStreamableHttpClient(input);
  let legacy: Promise<McpStreamableHttpClient> | null = null;
  const toLegacy = (modern: McpStreamableHttpClient) => {
    legacy ??= (async () => {
      await modern.close().catch(() => undefined);
      try {
        client = await connectOnce(input, "legacy");
        return client;
      } catch (error) {
        throw legacyMcpClientError(error);
      }
    })();
    return legacy;
  };
  return {
    async use(use) {
      const used = client;
      try {
        return await use(used);
      } catch (error) {
        if (!isModernEraResultMismatch(used, error)) throw await withoutSentValues(used, error);
      }
      const replaced = await toLegacy(used);
      try {
        return await use(replaced);
      } catch (error) {
        throw await withoutSentValues(replaced, error);
      }
    },
    era() {
      try {
        return client.getProtocolEra();
      } catch {
        return undefined;
      }
    },
    async close(options = {}) {
      const closing = client;
      if (options.terminate) {
        const transport = closing.transport as StreamableHTTPClientTransport | undefined;
        await transport?.terminateSession?.().catch(() => undefined);
      }
      await closing.close().catch(() => undefined);
    },
  };
}

/** The same error, so its class and code still classify it, without what the server was sent. */
async function withoutSentValues(client: McpStreamableHttpClient, error: unknown) {
  return (await mcpClientSentCredentials(client)?.redactError(error, "sent")) ?? error;
}

/** Run `use` against a connected client, then close it. */
export async function withMcpStreamableHttpClient<T>(
  input: McpStreamableHttpConnectInput,
  use: (client: McpStreamableHttpClient) => Promise<T>,
): Promise<T> {
  const session = await openMcpStreamableHttpSession(input);
  try {
    return await session.use(use);
  } finally {
    await session.close();
  }
}

export function isModernEraResultMismatch(
  client: McpStreamableHttpClient,
  error: unknown,
): boolean {
  try {
    return (
      client.getProtocolEra() === "modern" &&
      SdkError.isInstance(error) &&
      error.code === SdkErrorCode.InvalidResult &&
      (error.data as { violation?: unknown } | undefined)?.violation === "missing-resultType"
    );
  } catch {
    return false;
  }
}

/** One malformed tool must not cost a server its whole list, here as in turns. */
class ToolListTransport extends StreamableHTTPClientTransport {
  private readonly toolLists = new McpToolListRepair(isSpecType);

  override onmessage: NonNullable<StreamableHTTPClientTransport["onmessage"]> = (message) =>
    this.toolLists.received(message);

  override send(...args: Parameters<StreamableHTTPClientTransport["send"]>) {
    this.toolLists.sent(args[0]);
    return super.send(...args);
  }
}

async function connectOnce(
  input: McpStreamableHttpConnectInput,
  mode: "auto" | "legacy",
): Promise<McpStreamableHttpClient> {
  const sent = input.sentCredentials ?? new McpSentCredentials();
  const send = input.fetch ?? fetch;
  const client = new Client(
    { name: input.clientName, version: input.clientVersion },
    { capabilities: input.capabilities ?? {}, versionNegotiation: { mode } },
  );
  const transport = new ToolListTransport(new URL(input.url), {
    ...(input.requestInit ? { requestInit: input.requestInit } : {}),
    fetch: async (url, init) => {
      sent.record(url, init);
      return await send(url, init);
    },
  });
  sentByClient.set(client, sent);
  try {
    await client.connect(transport, {
      timeout: input.timeoutMs,
      maxTotalTimeout: input.timeoutMs,
    });
    return client;
  } catch (error) {
    await client.close().catch(() => undefined);
    throw await sent.redactError(error, "sent");
  }
}

/**
 * Re-express a v2 client failure in the shape the 2025-era SDK used
 * ("MCP error <code>: <message>", "Streamable HTTP error: <message>"), which
 * operator-facing classification and messages were written against.
 */
export function legacyMcpClientError(error: unknown): unknown {
  try {
    let legacy: Error & { code?: unknown; data?: unknown };
    if (ProtocolError.isInstance(error)) {
      legacy = Object.assign(new Error(`MCP error ${error.code}: ${error.message}`), {
        name: "McpError",
        code: error.code,
        data: error.data,
      });
    } else if (SdkError.isInstance(error) && error.code === SdkErrorCode.RequestTimeout) {
      legacy = Object.assign(new Error(`MCP error -32001: ${error.message}`), {
        name: "McpError",
        code: -32_001,
        data: error.data,
      });
    } else if (SdkError.isInstance(error) && error.code === SdkErrorCode.ConnectionClosed) {
      legacy = Object.assign(new Error(`MCP error -32000: ${error.message}`), {
        name: "McpError",
        code: -32_000,
      });
    } else if (SdkHttpError.isInstance(error)) {
      const status = (error.data as { status?: unknown } | undefined)?.status;
      legacy = Object.assign(new Error(`Streamable HTTP error: ${error.message}`), {
        code: typeof status === "number" ? status : -1,
      });
    } else if (
      SdkError.isInstance(error) &&
      error.code === SdkErrorCode.ClientHttpUnexpectedContent
    ) {
      legacy = Object.assign(new Error(`Streamable HTTP error: ${error.message}`), { code: -1 });
    } else {
      return error;
    }
    if (error instanceof Error && error.stack) legacy.stack = error.stack;
    return legacy;
  } catch {
    return error;
  }
}

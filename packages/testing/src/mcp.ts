import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import * as z from "zod/v4";

export type TestMcpToolCall = {
  tool: string;
  args: Record<string, unknown>;
};

export type TestMcpRequest = {
  httpMethod: string;
  jsonRpcMethod: string | null;
};

export type TestMcpServer = {
  url: string;
  calls: TestMcpToolCall[];
  requests: TestMcpRequest[];
  close: () => void;
};

export function startTestMcpServer(
  options: {
    requiredAuthorization?: string;
    requiredHeaders?: Record<string, string>;
    // Permission-scoped tool registration: returns the extra tool names that the
    // calling request's bearer token is authorized to see, in addition to the
    // always-present base tools. Mirrors the production first-party MCP server,
    // whose tools/list response varies by the delegated token's grant.
    toolsForAuthorization?: (authorization: string | null) => string[];
    /**
     * Real registrations for some scoped tools: a tool named here is
     * registered with its config (description, input shape, annotations), as
     * the production server registers it, instead of the placeholder.
     */
    scopedToolConfigs?: ReadonlyMap<string, Parameters<McpServer["registerTool"]>[1]>;
    forbiddenTools?: string[];
    unauthorizedAuthenticateHeader?: string;
    forbiddenAuthenticateHeader?: string;
    // JSON-RPC methods that get a 401 even when auth headers are satisfied. Lets a
    // test connect successfully (its `initialize` handshake passes) and then fail
    // a later request such as `tools/list`, reproducing a credential that is valid
    // at connect but rejected at run time.
    unauthorizedForMethods?: string[];
    // JSON-RPC methods that get a generic 500. Lets a test connect successfully
    // and then fail a later request with a NON-auth error, modeling an optional
    // integration that is simply down (provider 5xx) rather than unauthenticated.
    serverErrorForMethods?: string[];
    // Per-request Authorization validator. Called for EVERY request with the raw
    // `authorization` header; returning false → 401. Unlike requiredHeaders (a
    // static string match) this can decode/verify a token — e.g. reject an
    // expired signed bearer — so a test can prove a token that is valid at
    // connect is rejected once the clock advances past its TTL.
    validateAuthorization?: (authorization: string | null) => boolean | Promise<boolean>;
    // Optional call gate for attempt/control race tests. The call is recorded
    // before this hook runs, so a test can pause or replace its owner while the
    // remote side effect is observably in flight.
    beforeToolCall?: (call: TestMcpToolCall) => void | Promise<void>;
    /** Inflate one advertised definition to exercise runtime list-size limits. */
    toolDescriptionBytes?: number;
    /** Inflate one successful call result to exercise runtime result-size limits. */
    toolResultBytes?: number;
    /** Return a protocol-successful HTTP response carrying MCP `isError: true`. */
    toolResultIsError?: boolean;
    /** Override the search result text with a provider-only regression sentinel. */
    toolResultText?: string;
    /** Add private MCP result metadata for runtime projection boundary tests. */
    toolResultMeta?: Record<string, unknown>;
    /** Advertise the optional MCP output/effect metadata used by catalog tests. */
    richToolMetadata?: boolean;
    /** Tool `_meta` advertised in tools/list, keyed by the base tool name. */
    toolMeta?: Record<string, Record<string, unknown>>;
    /** `serverInfo.icons` sent in the `initialize` result (MCP 2025-11-25). */
    serverIcons?: Array<{
      src: string;
      mimeType?: string;
      sizes?: string[];
      theme?: "light" | "dark";
    }>;
    /** Fixed loopback port (dev fixtures); tests use a random free port. */
    port?: number;
    /**
     * Also serve the first-party workspace route (`/v1/workspaces/<id>/mcp`),
     * so a test can configure this server as Opengeni's own.
     */
    servesWorkspaceRoute?: boolean;
  } = {},
): TestMcpServer {
  const calls: TestMcpToolCall[] = [];
  const requests: TestMcpRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? 0,
    ...(options.toolDescriptionBytes || options.toolResultBytes ? { idleTimeout: 60 } : {}),
    async fetch(request) {
      const url = new URL(request.url);
      if (
        url.pathname !== "/mcp" &&
        !(options.servesWorkspaceRoute && /^\/v1\/workspaces\/[^/]+\/mcp$/.test(url.pathname))
      ) {
        return new Response("not found", { status: 404 });
      }
      requests.push({
        httpMethod: request.method,
        jsonRpcMethod: await jsonRpcMethod(request),
      });
      if (
        options.requiredAuthorization &&
        request.headers.get("authorization") !== options.requiredAuthorization
      ) {
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: {
            "content-type": "application/json",
            ...(options.unauthorizedAuthenticateHeader
              ? { "www-authenticate": options.unauthorizedAuthenticateHeader }
              : {}),
          },
        });
      }
      for (const [name, expected] of Object.entries(options.requiredHeaders ?? {})) {
        if (request.headers.get(name) !== expected) {
          return new Response(JSON.stringify({ error: "unauthorized" }), {
            status: 401,
            headers: {
              "content-type": "application/json",
              ...(options.unauthorizedAuthenticateHeader
                ? { "www-authenticate": options.unauthorizedAuthenticateHeader }
                : {}),
            },
          });
        }
      }
      if (
        options.validateAuthorization &&
        !(await options.validateAuthorization(request.headers.get("authorization")))
      ) {
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: {
            "content-type": "application/json",
            ...(options.unauthorizedAuthenticateHeader
              ? { "www-authenticate": options.unauthorizedAuthenticateHeader }
              : {}),
          },
        });
      }
      if (await matchesJsonRpcMethod(request, options.unauthorizedForMethods ?? [])) {
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: {
            "content-type": "application/json",
            ...(options.unauthorizedAuthenticateHeader
              ? { "www-authenticate": options.unauthorizedAuthenticateHeader }
              : {}),
          },
        });
      }
      if (await matchesJsonRpcMethod(request, options.serverErrorForMethods ?? [])) {
        return new Response(JSON.stringify({ error: "internal_error" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      const forbiddenTool = await forbiddenToolName(request, options.forbiddenTools ?? []);
      if (forbiddenTool) {
        return new Response(JSON.stringify({ error: "insufficient_scope", tool: forbiddenTool }), {
          status: 403,
          headers: {
            "content-type": "application/json",
            ...(options.forbiddenAuthenticateHeader
              ? { "www-authenticate": options.forbiddenAuthenticateHeader }
              : {}),
          },
        });
      }
      const transport = new WebStandardStreamableHTTPServerTransport({
        enableJsonResponse: true,
      });
      const scopedTools = options.toolsForAuthorization
        ? options.toolsForAuthorization(request.headers.get("authorization"))
        : undefined;
      const mcp = buildServer(
        calls,
        scopedTools,
        options.beforeToolCall,
        options.toolDescriptionBytes,
        options.toolResultBytes,
        options.toolResultIsError,
        options.toolResultText,
        options.toolResultMeta,
        options.richToolMetadata,
        options.toolMeta,
        options.serverIcons,
        options.scopedToolConfigs,
      );
      await mcp.connect(transport);
      return await transport.handleRequest(request);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    calls,
    requests,
    close: () => server.stop(true),
  };
}

async function jsonRpcMethod(request: Request): Promise<string | null> {
  if (request.method !== "POST") {
    return null;
  }
  try {
    const body = (await request.clone().json()) as { method?: unknown };
    return typeof body.method === "string" ? body.method : null;
  } catch {
    return null;
  }
}

async function matchesJsonRpcMethod(request: Request, methods: string[]): Promise<boolean> {
  if (methods.length === 0 || request.method !== "POST") {
    return false;
  }
  const method = await jsonRpcMethod(request);
  return method !== null && methods.includes(method);
}

async function forbiddenToolName(
  request: Request,
  forbiddenTools: string[],
): Promise<string | null> {
  if (forbiddenTools.length === 0 || request.method !== "POST") {
    return null;
  }
  try {
    const body = (await request.clone().json()) as {
      method?: unknown;
      params?: { name?: unknown };
    };
    const name =
      body.method === "tools/call" && typeof body.params?.name === "string"
        ? body.params.name
        : null;
    return name && forbiddenTools.includes(name) ? name : null;
  } catch {
    return null;
  }
}

function buildServer(
  calls: TestMcpToolCall[],
  scopedTools?: string[],
  beforeToolCall?: (call: TestMcpToolCall) => void | Promise<void>,
  toolDescriptionBytes?: number,
  toolResultBytes?: number,
  toolResultIsError?: boolean,
  toolResultText?: string,
  toolResultMeta?: Record<string, unknown>,
  richToolMetadata?: boolean,
  toolMeta?: Record<string, Record<string, unknown>>,
  serverIcons?: Array<{
    src: string;
    mimeType?: string;
    sizes?: string[];
    theme?: "light" | "dark";
  }>,
  scopedToolConfigs?: ReadonlyMap<string, Parameters<McpServer["registerTool"]>[1]>,
): McpServer {
  const server = new McpServer({
    name: "test-document-search",
    version: "1.0.0",
    ...(serverIcons ? { icons: serverIcons } : {}),
  });
  server.registerTool(
    "search_documents",
    {
      description: toolDescriptionBytes
        ? "d".repeat(toolDescriptionBytes)
        : "Search indexed documents.",
      inputSchema: {
        query: z.string(),
      },
      ...(toolMeta?.search_documents ? { _meta: toolMeta.search_documents } : {}),
    },
    async ({ query }) => {
      const call = { tool: "search_documents", args: { query } };
      calls.push(call);
      await beforeToolCall?.(call);
      return {
        ...(toolResultIsError ? { isError: true } : {}),
        ...(toolResultMeta ? { _meta: toolResultMeta } : {}),
        content: [
          {
            type: "text",
            text:
              toolResultText ??
              (toolResultBytes ? "r".repeat(toolResultBytes) : `found document for ${query}`),
          },
        ],
      };
    },
  );
  if (richToolMetadata) {
    server.registerTool(
      "summarize_document",
      {
        title: "Summarize document",
        description: "Return one structured document summary.",
        inputSchema: { id: z.string() },
        outputSchema: { summary: z.string(), sourceId: z.string() },
        annotations: {
          title: "Document summary",
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ id }) => {
        const call = { tool: "summarize_document", args: { id } };
        calls.push(call);
        await beforeToolCall?.(call);
        const structuredContent = { summary: `summary for ${id}`, sourceId: id };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }],
          structuredContent,
        };
      },
    );
  }
  server.registerTool(
    "fetch_document",
    {
      description: "Fetch one indexed document.",
      inputSchema: {
        id: z.string(),
      },
      ...(toolMeta?.fetch_document ? { _meta: toolMeta.fetch_document } : {}),
    },
    async ({ id }) => {
      const call = { tool: "fetch_document", args: { id } };
      calls.push(call);
      await beforeToolCall?.(call);
      return {
        content: [{ type: "text", text: `document ${id}` }],
      };
    },
  );
  // Permission-scoped tools, registered only when the caller's grant includes
  // them. The base tools above are always present, mirroring tools that every
  // grant can see.
  for (const toolName of scopedTools ?? []) {
    const config = scopedToolConfigs?.get(toolName);
    const takesInput = Boolean((config as { inputSchema?: unknown } | undefined)?.inputSchema);
    server.registerTool(
      toolName,
      config ?? {
        description: `Scoped tool ${toolName}.`,
        inputSchema: {},
      },
      async (input: Record<string, unknown>) => {
        // Without an input shape of its own, a tool gets no arguments here.
        const call = { tool: toolName, args: takesInput ? input : {} };
        calls.push(call);
        await beforeToolCall?.(call);
        return {
          content: [{ type: "text", text: `ran ${toolName}` }],
        };
      },
    );
  }
  return server;
}

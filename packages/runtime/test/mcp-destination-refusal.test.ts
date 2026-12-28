import { afterEach, expect, mock, test } from "bun:test";
import { Server as LegacyServer } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport as LegacyServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { testSettings } from "@opengeni/testing/settings";
import { configureRuntimeMetricsHooks, prepareAgentTools } from "../src/index";

afterEach(() => configureRuntimeMetricsHooks(null));

/**
 * Set up a connector whose MCP server answers `failing` methods (every one by
 * default) with HTTP `status` (`rpc_error`: HTTP 200 carrying a JSON-RPC
 * error), then list its tools as a turn does.
 */
async function setUpConnector(
  status: number | "ok" | "rpc_error",
  credential: {
    reportMcpSetupFailure: (status: number) => Promise<boolean>;
    clearMcpSetupFailure?: () => Promise<boolean>;
    reportMcpCredentialRefused?: (status: number) => Promise<boolean>;
  },
  failing?: string,
  options: { sessions?: boolean; refusal?: () => Response; callTool?: boolean } = {},
) {
  // A 2025-era server: the client probes `server/discover`, falls back to
  // `initialize`, then lists its tools. With sessions, one stateful server.
  const connect = async () => {
    const mcp = new LegacyServer(
      { name: "fixture", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "echo", description: "Echo.", inputSchema: { type: "object" } }],
    }));
    const transport = new LegacyServerTransport({
      enableJsonResponse: true,
      ...(options.sessions ? { sessionIdGenerator: () => crypto.randomUUID() } : {}),
    });
    await mcp.connect(transport);
    return transport;
  };
  const stateful = options.sessions ? await connect() : null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      return await (stateful ?? (await connect())).handleRequest(request);
    },
  });
  const network = mock(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { method, id } = JSON.parse(String(init?.body ?? "{}")) as {
      method?: string;
      id?: string | number;
    };
    if (status === "rpc_error" && method === failing) {
      return Response.json({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: "Internal error" },
      });
    }
    if (typeof status === "number" && (failing === undefined || method === failing)) {
      return options.refusal?.() ?? new Response("unavailable", { status });
    }
    return await fetch(`http://127.0.0.1:${server.port}/mcp`, init);
  });
  const connectionId = crypto.randomUUID();
  const warn = console.warn;
  console.warn = () => {};
  try {
    const prepared = await prepareAgentTools(
      testSettings({
        integrationsAllowPrivateNetworkTargets: true,
        mcpServers: [
          {
            id: "server",
            url: "http://127.0.0.1:9/mcp",
            connectionRef: { providerDomain: "127.0.0.1", kind: "api_key" },
          },
        ],
      }),
      [{ kind: "mcp", id: "server", optional: true }],
      {
        workspaceId: crypto.randomUUID(),
        mcpFetchImpl: network,
        resolveCredential: async () => ({
          status: "ok",
          connectionId,
          headers: { Authorization: "Bearer test-only" },
          ...credential,
        }),
      },
    );
    try {
      const tools = await prepared.mcpServers[0]?.listTools().catch(() => null);
      if (options.callTool)
        await prepared.mcpServers[0]!.callTool(tools![0]!.name, {}).catch(() => null);
      return { network, tools: tools?.length ?? null };
    } finally {
      await prepared.close();
    }
  } finally {
    console.warn = warn;
    server.stop(true);
  }
}

test("a server that answers setup with an error is saved for connection settings", async () => {
  // Connecting (Opengeni production answered every request 503), or listing.
  for (const [status, failing] of [
    [503, undefined],
    [500, undefined],
    [403, undefined],
    [503, "initialize"],
    [403, "initialize"],
    [503, "tools/list"],
    [404, "tools/list"],
  ] as const) {
    const reportMcpSetupFailure = mock(async (_status: number) => true);
    const { network, tools } = await setUpConnector(status, { reportMcpSetupFailure }, failing);
    expect(network).toHaveBeenCalled();
    expect(tools ?? 0).toBe(0);
    // A retried connect may save the same answer again; the write is a no-op.
    expect(new Set(reportMcpSetupFailure.mock.calls.flat()), `${status} ${failing}`).toEqual(
      new Set([status]),
    );
  }
  // A 404 within a session only says the session expired.
  const expired = mock(async (_status: number) => true);
  await setUpConnector(404, { reportMcpSetupFailure: expired }, "tools/list", { sessions: true });
  expect(expired).not.toHaveBeenCalled();
  // 401 renews the sign-in or asks for it; it is no server diagnostic.
  const reportMcpSetupFailure = mock(async (_status: number) => true);
  await setUpConnector(401, { reportMcpSetupFailure });
  expect(reportMcpSetupFailure).not.toHaveBeenCalled();
});

/** What each callback was told when setup got this answer. */
async function setupRefusal(status: number, refusal: () => Response, failing?: string) {
  const reportMcpSetupFailure = mock(async (_status: number) => true);
  const reportMcpCredentialRefused = mock(async (_status: number) => true);
  await setUpConnector(status, { reportMcpSetupFailure, reportMcpCredentialRefused }, failing, {
    refusal,
  });
  return {
    refused: [...new Set(reportMcpCredentialRefused.mock.calls.flat())],
    diagnosed: [...new Set(reportMcpSetupFailure.mock.calls.flat())],
  };
}

test("a server that refuses the credential during setup stops the connection", async () => {
  for (const failing of [undefined, "initialize", "tools/list"]) {
    // 401 needs no explanation, and never becomes a server diagnostic.
    expect(await setupRefusal(401, () => new Response(null, { status: 401 }), failing)).toEqual({
      refused: [401],
      diagnosed: [],
    });
    expect(
      await setupRefusal(
        403,
        () => Response.json({ error: "This API key has been revoked" }, { status: 403 }),
        failing,
      ),
    ).toEqual({ refused: [403], diagnosed: [] });
  }
  for (const refusal of [
    () =>
      Response.json(
        { error: "API keys are not available for this organization", code: "FORBIDDEN" },
        { status: 403 },
      ),
    () => Response.json({ error: { code: "invalid_api_key" } }, { status: 403 }),
    () => new Response("Token is invalid", { status: 403 }),
    () =>
      new Response(null, {
        status: 403,
        headers: { "www-authenticate": 'Bearer error="invalid_token"' },
      }),
  ])
    expect(await setupRefusal(403, refusal)).toEqual({ refused: [403], diagnosed: [] });
});

test("any other refusal or outage keeps the connection in use", async () => {
  for (const refusal of [
    () => new Response(null, { status: 403 }),
    () => new Response("Forbidden", { status: 403 }),
    () => Response.json({ error: "API key rate limit exceeded" }, { status: 403 }),
    () => Response.json({ error: "API key not allowed from this IP address" }, { status: 403 }),
    () => Response.json({ error: "Credentials can't be checked, try again" }, { status: 403 }),
    () => new Response("Service unavailable: could not verify access token", { status: 403 }),
    () => new Response("Unable to reach the service that checks credentials", { status: 403 }),
    () => new Response("The access token could not be verified: JWKS failed", { status: 403 }),
    // What an API gateway says about a path that doesn't exist.
    () => Response.json({ message: "Missing Authentication Token" }, { status: 403 }),
    // A firewall's page, whatever it says, and an answer too long to be one.
    () =>
      new Response("<p>Invalid token</p>", {
        status: 403,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    () => new Response(`invalid api key ${"x".repeat(20_000)}`, { status: 403 }),
  ])
    expect(await setupRefusal(403, refusal)).toEqual({ refused: [], diagnosed: [403] });
  expect(await setupRefusal(503, () => new Response("invalid API key", { status: 503 }))).toEqual({
    refused: [],
    diagnosed: [503],
  });
  // A missing scope asks for more access instead.
  const scope = await setupRefusal(
    403,
    () =>
      new Response("invalid token", {
        status: 403,
        headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="read"' },
      }),
  );
  expect(scope.refused).toEqual([]);
});

test("one tool's refusal never stops the connection", async () => {
  for (const status of [401, 403]) {
    const reportMcpCredentialRefused = mock(async (_status: number) => true);
    const { network, tools } = await setUpConnector(
      status,
      { reportMcpSetupFailure: async () => true, reportMcpCredentialRefused },
      "tools/call",
      { callTool: true, refusal: () => new Response("This API key is invalid", { status }) },
    );
    expect(tools).toBe(1);
    expect(network.mock.calls.some(([, init]) => String(init?.body).includes("tools/call"))).toBe(
      true,
    );
    expect(reportMcpCredentialRefused).not.toHaveBeenCalled();
  }
});

test("listing the server's tools clears a saved setup diagnostic", async () => {
  const reportMcpSetupFailure = mock(async (_status: number) => true);
  const clearMcpSetupFailure = mock(async () => true);
  const { tools } = await setUpConnector("ok", { reportMcpSetupFailure, clearMcpSetupFailure });
  expect(tools).toBe(1);
  expect(reportMcpSetupFailure).not.toHaveBeenCalled();
  // Only the tool list clears it, not the handshake.
  expect(clearMcpSetupFailure).toHaveBeenCalledTimes(1);
  // HTTP 200 alone is not a tool list: a JSON-RPC error keeps the diagnostic.
  const kept = mock(async () => true);
  const failed = await setUpConnector(
    "rpc_error",
    { reportMcpSetupFailure, clearMcpSetupFailure: kept },
    "tools/list",
  );
  expect(failed.tools ?? 0).toBe(0);
  expect(kept).not.toHaveBeenCalled();
});

test("an answer from the address clears a saved destination diagnostic once", async () => {
  const clearMcpDestinationRefusal = mock(async () => true);
  const reportMcpDestinationRefusal = mock(async (_reason: "blocked" | "unresolvable") => true);
  // Even a 401 proves the address was found and allowed.
  const network = mock(async () => new Response("unauthorized", { status: 401 }));
  let resolves = 0;
  const warn = console.warn;
  console.warn = () => {};
  try {
    const prepared = await prepareAgentTools(
      testSettings({
        integrationsAllowPrivateNetworkTargets: true,
        mcpServers: [
          {
            id: "flaky",
            url: "http://127.0.0.1:9/mcp",
            connectionRef: { providerDomain: "127.0.0.1", kind: "api_key" },
          },
        ],
      }),
      [{ kind: "mcp", id: "flaky", optional: true }],
      {
        workspaceId: crypto.randomUUID(),
        mcpFetchImpl: network,
        resolveCredential: async () => ({
          status: "ok",
          connectionId: crypto.randomUUID(),
          headers: { Authorization: "Bearer test-only" },
          reportMcpDestinationRefusal,
          // Only the resolve that read the saved diagnostic offers to clear it.
          ...(resolves++ === 0 ? { clearMcpDestinationRefusal } : {}),
        }),
      },
    );
    try {
      expect(network).toHaveBeenCalled();
      expect(clearMcpDestinationRefusal).toHaveBeenCalledTimes(1);
      expect(reportMcpDestinationRefusal).not.toHaveBeenCalled();
    } finally {
      await prepared.close();
    }
  } finally {
    console.warn = warn;
  }
});

test.each([
  ["https://127.0.0.1/mcp", "blocked", "private_or_special_use"],
  ["https://does-not-exist.invalid/mcp", "unresolvable", "dns_not_found"],
] as const)(
  "records a refused setup for %s without sending credentials",
  async (url, reason, diagnostic) => {
    const reportMcpDestinationRefusal = mock(async (_reason: "blocked" | "unresolvable") => true);
    const network = mock(async () => new Response("unexpected"));
    const outcomes: string[] = [];
    configureRuntimeMetricsHooks({
      onMcpLifecycle: (event) => {
        if (event.phase === "connect") outcomes.push(event.outcome);
      },
    });
    const logs = mock(() => {});
    const warn = console.warn;
    console.warn = logs;
    try {
      const prepared = await prepareAgentTools(
        testSettings({
          environment: "production",
          sandboxBackend: "none",
          mcpServers: [
            {
              id: "blocked",
              url,
              connectionRef: { providerDomain: new URL(url).hostname, kind: "api_key" },
            },
          ],
        }),
        [{ kind: "mcp", id: "blocked", optional: true }],
        {
          workspaceId: crypto.randomUUID(),
          mcpFetchImpl: network,
          resolveCredential: async () => ({
            status: "ok",
            connectionId: crypto.randomUUID(),
            headers: { Authorization: "Bearer test-only" },
            reportMcpDestinationRefusal,
          }),
        },
      );
      try {
        expect(prepared.mcpServers).toHaveLength(0);
        expect(reportMcpDestinationRefusal.mock.calls, JSON.stringify(logs.mock.calls)).toEqual([
          [reason],
        ]);
        expect(outcomes).toEqual(["refused_by_policy"]);
        expect(network).not.toHaveBeenCalled();
        expect(JSON.stringify(logs.mock.calls)).toContain(diagnostic);
        expect(JSON.stringify(logs.mock.calls)).not.toContain(url);
      } finally {
        await prepared.close();
      }
    } finally {
      console.warn = warn;
    }
  },
);

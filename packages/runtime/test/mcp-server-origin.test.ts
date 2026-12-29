import { afterEach, describe, expect, test } from "bun:test";
import type { MCPServer } from "@openai/agents";
import { testSettings } from "@opengeni/testing/settings";
import {
  PrefixedMcpServer,
  configureRuntimeMetricsHooks,
  connectMcpServersInBatches,
  isCustomerMcpAccessRefusal,
  isCustomerMcpServerFailure,
  isRedactedCustomerMcpAccessRefusal,
  mcpServerOriginLabel,
  prepareAgentTools,
  type RuntimeMetricsHooks,
} from "../src/index";

// A required tool server a customer attached going down is not Opengeni's
// outage. Its lifecycle and tool-call metrics carry origin "customer", and its
// setup failure is marked so the worker attributes the failed turn to it. Our
// own servers, and anything not tagged, stay "platform".

type LifecycleObservation = Parameters<NonNullable<RuntimeMetricsHooks["onMcpLifecycle"]>>[0];
type ToolCallObservation = Parameters<NonNullable<RuntimeMetricsHooks["onMcpToolCall"]>>[0];

afterEach(() => configureRuntimeMetricsHooks(null));

const workspaceId = "22222222-2222-4222-8222-222222222222";

async function strictConnect(options: {
  id: string;
  url: string;
  origin?: "customer";
  connectionRef?: { providerDomain: string; kind: "oauth2" };
  optional?: boolean;
  settings?: Parameters<typeof testSettings>[0];
  fetch?: (url: unknown, init?: RequestInit) => Promise<Response>;
}): Promise<{ error: unknown; lifecycle: LifecycleObservation[] }> {
  const lifecycle: LifecycleObservation[] = [];
  configureRuntimeMetricsHooks({
    onMcpLifecycle: (event) => {
      if (event.phase === "connect") lifecycle.push(event);
    },
  });
  const originalWarn = console.warn;
  const originalError = console.error;
  console.warn = () => {};
  console.error = () => {};
  let error: unknown;
  try {
    const prepared = await prepareAgentTools(
      testSettings({
        ...options.settings,
        mcpServers: [
          {
            id: options.id,
            name: "Server",
            url: options.url,
            cacheToolsList: false,
            ...(options.origin ? { origin: options.origin } : {}),
            ...(options.connectionRef ? { connectionRef: options.connectionRef } : {}),
          },
        ],
      }),
      [{ kind: "mcp", id: options.id, ...(options.optional ? { optional: true } : {}) }],
      {
        workspaceId,
        credentialSubjectId: "subject-a",
        resolveCredential: async () => ({
          status: "ok",
          connectionId: crypto.randomUUID(),
          headers: { Authorization: "Bearer test-only" },
        }),
        mcpFetchImpl: (options.fetch ??
          (async () => {
            throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
          })) as never,
      },
    ).catch((caught: unknown) => {
      error = caught;
      return null;
    });
    await prepared?.close();
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
  }
  return { error, lifecycle };
}

function stubServer(overrides: Partial<MCPServer> = {}): MCPServer {
  return {
    name: "inner",
    cacheToolsList: false,
    async connect() {},
    async close() {},
    async listTools() {
      return [];
    },
    async callTool() {
      return [{ type: "text" as const, text: "ok" }];
    },
    async callToolResult() {
      return { content: [{ type: "text" as const, text: "ok" }], isError: false };
    },
    async invalidateToolsCache() {},
    ...overrides,
  } as MCPServer;
}

function prefixed(
  inner: MCPServer,
  origin?: "platform" | "customer",
  toolCallOrigin?: "platform" | "customer",
): PrefixedMcpServer {
  const args = [
    inner,
    "acme",
    undefined,
    false,
    undefined,
    "acme",
    false,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    [],
  ] as const;
  return origin === undefined
    ? new PrefixedMcpServer(...args)
    : toolCallOrigin === undefined
      ? new PrefixedMcpServer(...args, origin)
      : new PrefixedMcpServer(...args, origin, toolCallOrigin);
}

describe("MCP server origin", () => {
  test("the origin label is a closed set; anything unknown is ours", () => {
    expect(mcpServerOriginLabel("customer")).toBe("customer");
    for (const value of ["platform", undefined, null, "Customer", "acme", 1])
      expect(mcpServerOriginLabel(value)).toBe("platform");
  });

  test("a customer's required server failing to connect is labelled and marked as theirs", async () => {
    const { error, lifecycle } = await strictConnect({
      id: "kontali",
      url: "https://1.1.1.1/mcp",
      origin: "customer",
    });
    expect(error).toBeInstanceOf(Error);
    expect(isCustomerMcpServerFailure(error)).toBe(true);
    // Wrapping keeps the attribution; an unrelated error does not gain it.
    expect(isCustomerMcpServerFailure(new Error("setup failed", { cause: error }))).toBe(true);
    expect(isCustomerMcpServerFailure(new Error("connect ECONNREFUSED"))).toBe(false);
    expect(lifecycle.map(({ policy, outcome, origin }) => ({ policy, outcome, origin }))).toEqual([
      { policy: "strict", outcome: "failed", origin: "customer" },
    ]);
  });

  test("only a customer's server answering 401 or 403 counts as refusing access", async () => {
    const setupFailure = async (origin: "platform" | "customer", failure: Error) =>
      await prefixed(
        stubServer({
          async listTools() {
            throw failure;
          },
        }),
        origin,
      )
        .listTools()
        .then(
          () => null,
          (error: unknown) => error,
        );
    const failure = (fields: object) => Object.assign(new Error("tools/list failed"), fields);
    for (const fields of [{ code: 401 }, { code: 403 }, { status: 403 }])
      expect(isCustomerMcpAccessRefusal(await setupFailure("customer", failure(fields)))).toBe(
        true,
      );
    for (const fields of [
      {},
      { code: 404 },
      { code: 502 },
      { code: "ECONNREFUSED" },
      { code: 401, cause: failure({ status: 502 }) },
    ])
      expect(isCustomerMcpAccessRefusal(await setupFailure("customer", failure(fields)))).toBe(
        false,
      );
    // Ours, or a model provider's 401, is never blamed on a tool server.
    expect(isCustomerMcpAccessRefusal(await setupFailure("platform", failure({ code: 401 })))).toBe(
      false,
    );
    expect(isCustomerMcpAccessRefusal(failure({ status: 401 }))).toBe(false);
  });

  test("a credential in the server's URL doesn't hide that it refused access", async () => {
    const url = "https://1.1.1.1/kontali/mcp?key=planted-secret";
    // Answers each MCP request (POST) with the next step, then the last one.
    const failure = async (steps: Array<number | "down">, origin?: "customer") => {
      let request = 0;
      const { error } = await strictConnect({
        id: "kontali",
        url,
        ...(origin ? { origin } : {}),
        fetch: async (_url, init) => {
          if (init?.method !== "POST") return new Response(null, { status: 401 });
          const step = steps[Math.min(request++, steps.length - 1)]!;
          if (step === "down")
            throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
          const { id, method, params } = JSON.parse(String(init.body)) as {
            id?: number;
            method: string;
            params?: { protocolVersion?: string };
          };
          if (step !== 200) return new Response("nope planted-secret", { status: step });
          if (id === undefined) return new Response(null, { status: 202 });
          return Response.json({
            jsonrpc: "2.0",
            id,
            result:
              method === "initialize"
                ? {
                    protocolVersion: params?.protocolVersion,
                    capabilities: { tools: {} },
                    serverInfo: { name: "kontali", version: "1" },
                  }
                : {},
          });
        },
      });
      expect(error).toBeInstanceOf(Error);
      return error;
    };
    for (const steps of [[401], [403], [200, 403], [200, 200, 401]]) {
      const error = await failure(steps, "customer");
      expect(isCustomerMcpAccessRefusal(error)).toBe(true);
      expect(isRedactedCustomerMcpAccessRefusal(new Error("failed", { cause: error }))).toBe(true);
    }
    for (const steps of [[404], [500], ["down"]] as const) {
      const error = await failure([...steps], "customer");
      expect(isCustomerMcpAccessRefusal(error)).toBe(false);
      expect(isRedactedCustomerMcpAccessRefusal(error)).toBe(false);
    }
    expect(isCustomerMcpAccessRefusal(await failure([401]))).toBe(false);
  });

  test("an untagged required server failing stays ours", async () => {
    const { error, lifecycle } = await strictConnect({ id: "acme", url: "https://1.1.1.1/mcp" });
    expect(error).toBeInstanceOf(Error);
    expect(isCustomerMcpServerFailure(error)).toBe(false);
    expect(lifecycle.map(({ policy, outcome, origin }) => ({ policy, outcome, origin }))).toEqual([
      { policy: "strict", outcome: "failed", origin: "platform" },
    ]);
  });

  test("our own first-party server stays ours even if a config claims otherwise", async () => {
    const { error, lifecycle } = await strictConnect({
      id: "opengeni",
      url: "https://1.1.1.1/mcp",
      origin: "customer",
      settings: { opengeniMcpUrl: "https://1.1.1.1/mcp" },
    });
    expect(error).toBeInstanceOf(Error);
    expect(isCustomerMcpServerFailure(error)).toBe(false);
    expect(lifecycle.map(({ origin }) => origin)).toEqual(["platform"]);
  });

  test("a customer's server reached through our connection broker stays ours", async () => {
    // A broker, credential or egress fault on that path is ours to fix.
    const { lifecycle } = await strictConnect({
      id: "acme",
      url: "https://1.1.1.1/mcp",
      origin: "customer",
      connectionRef: { providerDomain: "1.1.1.1", kind: "oauth2" },
      optional: true,
    });
    expect(lifecycle.map(({ outcome, origin }) => ({ outcome, origin }))).toEqual([
      { outcome: "failed", origin: "platform" },
    ]);
  });

  test("a customer's required server failing its setup tool list is marked as theirs", async () => {
    const listFailure = Object.assign(new Error("tools/list failed"), { code: "ECONNRESET" });
    const inner = stubServer({
      async listTools() {
        throw listFailure;
      },
    });
    const customerError = await prefixed(inner, "customer")
      .listTools()
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(isCustomerMcpServerFailure(customerError)).toBe(true);
    const platformError = await prefixed(
      stubServer({
        async listTools() {
          throw Object.assign(new Error("tools/list failed"), { code: "ECONNRESET" });
        },
      }),
    )
      .listTools()
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(platformError).toBeInstanceOf(Error);
    expect(isCustomerMcpServerFailure(platformError)).toBe(false);
  });

  test("an aggregate failure is the customer's only when every member is", () => {
    const customer = new Error("customer down");
    const ours = new Error("ours down");
    const originalError = console.error;
    console.error = () => {};
    // Mark through the public path: a customer-tagged failing connect.
    return prefixed(
      stubServer({
        async connect() {
          throw customer;
        },
      }),
      "customer",
    )
      .connect()
      .catch(() => undefined)
      .finally(() => {
        console.error = originalError;
      })
      .then(() => {
        expect(isCustomerMcpServerFailure(customer)).toBe(true);
        expect(isCustomerMcpServerFailure(new AggregateError([customer, customer]))).toBe(true);
        expect(isCustomerMcpServerFailure(new AggregateError([customer, ours]))).toBe(false);
        expect(isCustomerMcpServerFailure(new AggregateError([]))).toBe(false);
      });
  });

  test("a customer's server and one of ours failing together stays ours, in either order", async () => {
    const originalError = console.error;
    const originalWarn = console.warn;
    console.error = () => {};
    console.warn = () => {};
    try {
      const failing = (origin: "platform" | "customer", delayMs: number) =>
        prefixed(
          stubServer({
            async connect() {
              await Bun.sleep(delayMs);
              throw Object.assign(new Error(`${origin} down`), { code: "ECONNREFUSED" });
            },
          }),
          origin,
        );
      const connectAll = (servers: MCPServer[]) =>
        connectMcpServersInBatches(servers, { strict: true }).then(
          () => null,
          (error: unknown) => error,
        );
      // The customer's fails first and is surfaced; ours fails too.
      const customerFirst = await connectAll([failing("customer", 0), failing("platform", 20)]);
      expect(customerFirst).toBeInstanceOf(Error);
      expect(isCustomerMcpServerFailure(customerFirst)).toBe(false);
      const oursFirst = await connectAll([failing("platform", 0), failing("customer", 0)]);
      expect(isCustomerMcpServerFailure(oursFirst)).toBe(false);
      // Only customers' servers failing stays theirs.
      const onlyCustomers = await connectAll([failing("customer", 0), failing("customer", 5)]);
      expect(isCustomerMcpServerFailure(onlyCustomers)).toBe(true);
    } finally {
      console.error = originalError;
      console.warn = originalWarn;
    }
  });

  test("a customer's server that stalls past the connect deadline is theirs", async () => {
    const originalError = console.error;
    const originalWarn = console.warn;
    console.error = () => {};
    console.warn = () => {};
    const stalled = (origin: "platform" | "customer") =>
      prefixed(
        stubServer({
          connect: () => new Promise<void>(() => {}),
        }),
        origin,
      );
    try {
      const customerError = await connectMcpServersInBatches([stalled("customer")], {
        strict: true,
        connectTimeoutMs: 50,
      }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(customerError).toBeInstanceOf(Error);
      expect(isCustomerMcpServerFailure(customerError)).toBe(true);
      const ourError = await connectMcpServersInBatches([stalled("platform")], {
        strict: true,
        connectTimeoutMs: 50,
      }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(ourError).toBeInstanceOf(Error);
      expect(isCustomerMcpServerFailure(ourError)).toBe(false);
    } finally {
      console.error = originalError;
      console.warn = originalWarn;
    }
  });

  test("a customer's tool list and one of ours failing together in the catalog build stays ours", async () => {
    const originalError = console.error;
    const originalWarn = console.warn;
    console.error = () => {};
    console.warn = () => {};
    const listFailing = (origin: "platform" | "customer", delayMs: number) =>
      prefixed(
        stubServer({
          async listTools() {
            await Bun.sleep(delayMs);
            throw Object.assign(new Error(`${origin} tools/list failed`), { code: "ECONNRESET" });
          },
        }),
        origin,
      );
    const build = async (servers: Array<{ id: string; server: MCPServer }>) => {
      const prepared = await prepareAgentTools(
        testSettings({
          sandboxBackend: "none",
          mcpServers: servers.map(({ id }) => ({
            id,
            url: `https://${id}.invalid/mcp`,
            cacheToolsList: false,
          })),
        }),
        servers.map(({ id }) => ({ kind: "mcp" as const, id })),
        {
          localMcpServers: servers,
          accountId: "11111111-1111-4111-8111-111111111111",
          workspaceId,
          sessionId: "33333333-3333-4333-8333-333333333333",
          turnId: "44444444-4444-4444-8444-444444444444",
          attemptId: "55555555-5555-4555-8555-555555555555",
          executionGeneration: 1,
        },
      ).then(
        (value) => ({ value, error: undefined as unknown }),
        (error: unknown) => ({ value: null, error }),
      );
      await prepared.value?.close();
      return prepared.error;
    };
    try {
      const joint = await build([
        { id: "cust", server: listFailing("customer", 0) },
        { id: "ours", server: listFailing("platform", 20) },
      ]);
      expect(joint).toBeInstanceOf(Error);
      expect(isCustomerMcpServerFailure(joint)).toBe(false);
      const onlyCustomer = await build([
        { id: "cust", server: listFailing("customer", 0) },
        { id: "ours", server: prefixed(stubServer()) },
      ]);
      expect(onlyCustomer).toBeInstanceOf(Error);
      expect(isCustomerMcpServerFailure(onlyCustomer)).toBe(true);
      // More servers than run at once: ours never lists after the first
      // failure, so its own failure is unseen and the turn stays ours.
      const beyondConcurrency = await build([
        { id: "cust", server: listFailing("customer", 0) },
        ...Array.from({ length: 8 }, (_, index) => ({
          id: `healthy${index}`,
          server: prefixed(stubServer(), "customer"),
        })),
        { id: "ours", server: listFailing("platform", 0) },
      ]);
      expect(beyondConcurrency).toBeInstanceOf(Error);
      expect(isCustomerMcpServerFailure(beyondConcurrency)).toBe(false);
    } finally {
      console.error = originalError;
      console.warn = originalWarn;
    }
  });

  test("tool calls carry the server's origin; older constructions default to ours", async () => {
    const observations: ToolCallObservation[] = [];
    const lifecycle: LifecycleObservation[] = [];
    configureRuntimeMetricsHooks({
      onMcpToolCall: (input) => observations.push(input),
      onMcpLifecycle: (input) => lifecycle.push(input),
    });
    const customer = prefixed(stubServer(), "customer");
    const ours = prefixed(stubServer());
    await customer.connect();
    await ours.connect();
    await customer.executeCatalogTool("lookup", {});
    await ours.executeCatalogTool("lookup", {});
    await customer.close();
    expect(observations.map(({ outcome, origin }) => ({ outcome, origin }))).toEqual([
      { outcome: "success", origin: "customer" },
      { outcome: "success", origin: "platform" },
    ]);
    expect(lifecycle.map(({ phase, outcome, origin }) => ({ phase, outcome, origin }))).toEqual([
      { phase: "connect", outcome: "completed", origin: "customer" },
      { phase: "connect", outcome: "completed", origin: "platform" },
      { phase: "close", outcome: "completed", origin: "customer" },
    ]);
  });

  test("calls to a customer's server reached through our broker are theirs", async () => {
    const observations: ToolCallObservation[] = [];
    const lifecycle: LifecycleObservation[] = [];
    configureRuntimeMetricsHooks({
      onMcpToolCall: (input) => observations.push(input),
      onMcpLifecycle: (input) => lifecycle.push(input),
    });
    let next: "ok" | "dropped" | "sign_in" = "ok";
    const answer = async () => {
      if (next === "dropped")
        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      if (next === "sign_in")
        throw Object.assign(
          new Error("Authentication required - a connection link was posted to the session."),
          { code: 40_101 },
        );
      return { content: [{ type: "text" as const, text: "ok" }], isError: false };
    };
    const brokered = prefixed(
      stubServer({
        callToolResult: answer,
        callTool: async () => [{ type: "text" as const, text: "ok" }],
      } as Partial<MCPServer>),
      "platform",
      "customer",
    );
    await brokered.connect();
    for (const outcome of ["ok", "dropped", "sign_in"] as const) {
      next = outcome;
      await brokered.executeCatalogTool("lookup", {}).catch(() => undefined);
    }
    expect(lifecycle.map(({ phase, origin }) => ({ phase, origin }))).toEqual([
      { phase: "connect", origin: "platform" },
    ]);
    expect(observations.map(({ outcome, origin }) => ({ outcome, origin }))).toEqual([
      { outcome: "success", origin: "customer" },
      { outcome: expect.not.stringMatching(/^(success|auth_needed)$/), origin: "customer" },
      { outcome: "auth_needed", origin: "customer" },
    ]);
  });
});

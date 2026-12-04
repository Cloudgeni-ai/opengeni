import { afterEach, describe, expect, test } from "bun:test";
import type { MCPServer } from "@openai/agents";
import { testSettings } from "@opengeni/testing/settings";
import {
  PrefixedMcpServer,
  configureRuntimeMetricsHooks,
  isCustomerMcpServerFailure,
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
        mcpFetchImpl: async () => {
          throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
        },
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

function prefixed(inner: MCPServer, origin?: "platform" | "customer"): PrefixedMcpServer {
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
    : new PrefixedMcpServer(...args, origin);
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
});

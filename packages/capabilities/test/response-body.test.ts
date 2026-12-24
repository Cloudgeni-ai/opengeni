import { describe, expect, test } from "bun:test";
import { buildSchema, introspectionFromSchema } from "graphql";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  compileGraphqlRevision,
  compileOpenApiRevision,
  createPinnedIntegrationTransport,
  directIntegrationTransport,
  invokeGraphqlOperation,
  invokeOpenApiOperation,
} from "../src";

const revision = compileOpenApiRevision(
  {
    openapi: "3.0.3",
    info: { title: "Orders", version: "1" },
    servers: [{ url: "https://api.example.com/" }],
    paths: {
      "/orders": {
        get: { operationId: "orders.list", responses: { "200": { description: "Orders" } } },
        head: { operationId: "orders.check", responses: { "200": { description: "Exists" } } },
        post: { operationId: "orders.create", responses: { "201": { description: "Created" } } },
      },
    },
  },
  { definitionId: "orders" },
);

function invoke(toolId: string, response: Response, signal?: AbortSignal) {
  return invokeOpenApiOperation(
    {
      revision,
      authority: { accountId: "account-1", workspaceId: "workspace-1" },
      transport: directIntegrationTransport(async () => response),
      timeoutMs: 100,
    },
    toolId,
    {},
    signal,
  );
}

const JSON_TYPE = { "content-type": "application/json" };

/** Sends `parts` with a pause before each, then ends, stalls or breaks. */
function body(parts: string[], end: "close" | "stall" | "break", pauseMs = 0) {
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const part of parts) {
        await Bun.sleep(pauseMs);
        controller.enqueue(new TextEncoder().encode(part));
      }
      if (end === "close") controller.close();
      if (end === "break") controller.error(new TypeError("terminated"));
    },
  });
}

describe("an API integration's response body", () => {
  test("that stalls times out", async () => {
    const answer = () => new Response(body(['{"a":'], "stall"), { headers: JSON_TYPE });
    await expect(invoke("orders_list", answer())).rejects.toMatchObject({
      code: "request_timeout",
      outcome: "failed",
      retryable: true,
    });
    await expect(invoke("orders_create", answer())).rejects.toMatchObject({
      code: "request_timeout",
      outcome: "unknown",
      retryable: false,
    });
  }, 2_000);

  test("that keeps arriving is read past the timeout", async () => {
    const parts = ["[1", ",2", ",3", ",4", ",5]"];
    const result = await invoke(
      "orders_list",
      new Response(body(parts, "close", 40), { headers: JSON_TYPE }),
    );
    expect(result).toMatchObject({ ok: true, data: [1, 2, 3, 4, 5] });
  });

  test("is given up when the call is stopped", async () => {
    const stop = new AbortController();
    const invocation = invoke(
      "orders_list",
      new Response(body(["["], "stall"), { headers: JSON_TYPE }),
      stop.signal,
    );
    setTimeout(() => stop.abort(), 10);
    await expect(invocation).rejects.toMatchObject({ code: "request_failed" });
  }, 2_000);

  test("that a HEAD reply leaves out doesn't count toward the size limit", async () => {
    const provider = createServer((_request, reply) => {
      reply.writeHead(200, { "content-type": "application/pdf", "content-length": "50000000" });
      reply.end();
    });
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = provider.address() as AddressInfo;
      // The transport production uses, which gives a HEAD reply an empty stream.
      const pinned = createPinnedIntegrationTransport({
        network: { environment: "test" },
      });
      const result = await invokeOpenApiOperation(
        {
          revision,
          authority: { accountId: "account-1", workspaceId: "workspace-1" },
          transport: directIntegrationTransport((_input, init) =>
            pinned.fetch(`http://127.0.0.1:${port}/orders`, init),
          ),
        },
        "orders_check",
        {},
      );
      expect(result).toMatchObject({ ok: true, contentType: "application/pdf", data: null });
    } finally {
      provider.closeAllConnections();
      provider.close();
    }
  });

  test("that can't be read leaves a change unconfirmed unless it was refused", async () => {
    const outcome = (toolId: string, response: Response) =>
      invoke(toolId, response).then(
        () => "resolved",
        (error) => error.outcome,
      );
    const html = (status: number) => new Response("<html>", { status, headers: JSON_TYPE });
    expect(await outcome("orders_create", html(201))).toBe("unknown");
    expect(await outcome("orders_create", html(502))).toBe("unknown");
    expect(await outcome("orders_create", html(400))).toBe("failed");
    expect(await outcome("orders_create", html(408))).toBe("unknown");
    expect(await outcome("orders_list", html(200))).toBe("failed");
    const broken = () => new Response(body(["{"], "break"), { headers: JSON_TYPE });
    expect(await outcome("orders_create", broken())).toBe("unknown");
    expect(await outcome("orders_list", broken())).toBe("failed");
  });

  test("that is too large leaves a GraphQL change unconfirmed", async () => {
    const endpoint = "https://graphql.example.com/api";
    const graphql = compileGraphqlRevision(
      introspectionFromSchema(
        buildSchema("type Query { order: String } type Mutation { createOrder: String }"),
      ),
      { definitionId: "orders-graphql", endpoint },
    );
    const call = (toolId: string) =>
      invokeGraphqlOperation(
        {
          revision: graphql,
          endpoint,
          authority: { accountId: "account-1", workspaceId: "workspace-1" },
          transport: directIntegrationTransport(async () =>
            Response.json({ data: "x".repeat(200) }),
          ),
          maxResponseBytes: 100,
        },
        toolId,
        {},
      );
    await expect(call("mutation_createorder")).rejects.toMatchObject({
      code: "response_too_large",
      outcome: "unknown",
    });
    await expect(call("query_order")).rejects.toMatchObject({
      code: "response_too_large",
      outcome: "failed",
    });
  });
});

import { describe, expect, spyOn, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  CODEMODE_REFUSED_BEARER_DIRECTORY_PREFIX,
  CodemodeClient,
  CodemodeApprovalPendingError,
  CodemodeOperationError,
  CodemodeTransportError,
  CodemodeToolCallError,
  createCodemodeTools,
  createAttemptToolEnvironment,
  environmentCodemodeClient,
  isCodemodeCallerStaleError,
  codemodeRefusedBearerKey,
  temporaryCodemodeRefusedBearerStore,
  type AttemptToolDefinition,
} from "../src/index";

const scope = {
  accountId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
  sessionId: "33333333-3333-4333-8333-333333333333",
  turnId: "44444444-4444-4444-8444-444444444444",
  attemptId: "55555555-5555-4555-8555-555555555555",
  executionGeneration: 1,
};

const definition: AttemptToolDefinition = {
  identity: { serverId: "docs", toolName: "search" },
  modelName: "docs__search",
  inputSchema: { type: "object", properties: { query: { type: "string" } } },
  source: "docs",
  approval: "none",
  execute: async () => ({ content: [] }),
};

function operation(
  operationId: string,
  catalogDigest: string,
  state: "queued" | "running" | "completed" | "outcome_unknown",
) {
  const now = "2026-08-09T12:00:00.000Z";
  return {
    version: 1 as const,
    operationId,
    ...scope,
    catalogDigest,
    requestDigest: "a".repeat(64),
    identity: definition.identity,
    arguments: { query: "hello" },
    caller: { kind: "codemode" as const, subjectId: "agent:test" },
    state,
    result: state === "completed" ? { content: [{ type: "text" as const, text: "found" }] } : null,
    errorCode: state === "outcome_unknown" ? "tool_outcome_unknown" : null,
    errorMessage: state === "outcome_unknown" ? "Inspect actual state before retrying." : null,
    createdAt: now,
    claimedAt: now,
    executionStartedAt: now,
    completedAt: state === "completed" || state === "outcome_unknown" ? now : null,
    updatedAt: now,
  };
}

describe("CodemodeClient", () => {
  test("uses a transient direct bearer without requiring a token file", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [definition],
    }).catalog;
    const authorizations: Array<string | null> = [];
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        authorizations.push(request.headers.get("authorization"));
        return Response.json(catalog);
      },
    });
    try {
      const environment: Record<string, string> = {
        OPENGENI_CODEMODE_URL: `http://127.0.0.1:${server.port}/codemode`,
        OPENGENI_CODEMODE_TOKEN: "transient-attempt-bearer",
        // A stale ambient pointer must never override exact per-exec delivery.
        OPENGENI_CODEMODE_TOKEN_FILE: "/does/not/exist",
      };
      expect((await environmentCodemodeClient(environment).catalog()).digest).toBe(catalog.digest);
      expect(authorizations).toEqual(["Bearer transient-attempt-bearer"]);
    } finally {
      server.stop(true);
    }
  });

  test("warns about ignored arguments beside a result that stays the tool's own", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [definition],
    }).catalog;
    const operationId = "66666666-6666-4666-8666-666666666666";
    const note = "Ignored, not arguments of this tool: limt.";
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      for (const settledBy of ["submission", "read"] as const) {
        warn.mockClear();
        const headers = { "x-opengeni-ignored-arguments": JSON.stringify(note) };
        const completed = operation(operationId, catalog.digest, "completed");
        const client = new CodemodeClient({
          baseUrl: "https://api.example.test/codemode",
          token: "token",
          fetch: (async (input, init) => {
            if (String(input).endsWith("/catalog")) return Response.json(catalog);
            if (init?.method !== "POST") return Response.json(completed, { headers });
            return settledBy === "submission"
              ? Response.json({ operation: completed, dispatch: "terminal" }, { headers })
              : Response.json({
                  operation: operation(operationId, catalog.digest, "running"),
                  dispatch: "accepted",
                });
          }) as typeof fetch,
          pollIntervalMs: 50,
        });
        const result = await client.call(definition.identity, { query: "hello" }, { operationId });
        expect(result).toEqual({ content: [{ type: "text", text: "found" }] });
        expect(warn.mock.calls).toEqual([[`[codemode] search: ${note}`]]);
      }
    } finally {
      warn.mockRestore();
    }
  });

  test("builds the frozen namespace and polls one idempotent operation to completion", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      createdAt: new Date("2026-08-09T12:00:00.000Z"),
      definitions: [definition],
    }).catalog;
    const operationId = "66666666-6666-4666-8666-666666666666";
    const requests: Array<{
      url: string;
      authorization: string | null;
      apiContract: string | null;
      body: unknown;
    }> = [];
    let reads = 0;
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input);
      requests.push({
        url,
        authorization: new Headers(init?.headers).get("authorization"),
        apiContract: new Headers(init?.headers).get("x-opengeni-api-contract"),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      if (url.endsWith("/catalog")) return Response.json(catalog);
      if (url.endsWith("/calls")) {
        return Response.json({
          operation: operation(operationId, catalog.digest, "running"),
          dispatch: "accepted",
        });
      }
      reads += 1;
      return Response.json(
        operation(operationId, catalog.digest, reads === 1 ? "running" : "completed"),
      );
    }) as typeof fetch;
    const client = new CodemodeClient({
      baseUrl: "https://api.example.test/v1/workspaces/ws/codemode/",
      token: async () => "exact-attempt-token",
      fetch: fetchImpl,
      pollIntervalMs: 50,
    });
    const tools = await client.tools();
    const docs = tools.docs;
    if (!docs || typeof docs === "function") throw new Error("missing docs namespace");
    const search = docs.search;
    if (typeof search !== "function") throw new Error("missing search function");
    expect(await search({ query: "hello" }, { operationId })).toEqual({
      content: [{ type: "text", text: "found" }],
    });
    expect(requests.map(({ url }) => url)).toEqual([
      "https://api.example.test/v1/workspaces/ws/codemode/catalog",
      "https://api.example.test/v1/workspaces/ws/codemode/calls",
      `https://api.example.test/v1/workspaces/ws/codemode/calls/${operationId}`,
      `https://api.example.test/v1/workspaces/ws/codemode/calls/${operationId}`,
    ]);
    expect(
      requests.every(({ authorization }) => authorization === "Bearer exact-attempt-token"),
    ).toBe(true);
    expect(requests.every(({ apiContract }) => apiContract === null)).toBe(true);
    expect(requests[1]!.body).toMatchObject({ operationId, identity: definition.identity });
  });

  test("surfaces outcome-unknown distinctly and never silently retries the tool", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [definition],
    }).catalog;
    const operationId = "77777777-7777-4777-8777-777777777777";
    let posts = 0;
    const client = new CodemodeClient({
      baseUrl: "https://api.example.test/codemode",
      token: "token",
      fetch: (async (input) => {
        if (String(input).endsWith("/catalog")) return Response.json(catalog);
        posts += 1;
        return Response.json({
          operation: operation(operationId, catalog.digest, "outcome_unknown"),
          dispatch: "terminal",
        });
      }) as typeof fetch,
      pollIntervalMs: 50,
    });
    await expect(
      client.call(definition.identity, { query: "hello" }, { operationId }),
    ).rejects.toMatchObject({
      name: "CodemodeOperationError",
      code: "tool_outcome_unknown",
    } satisfies Partial<CodemodeOperationError>);
    expect(posts).toBe(1);
  });

  test("re-notifies a running operation so an expired execution claim can settle", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [definition],
    }).catalog;
    const operationId = "78787878-7878-4787-8787-787878787878";
    const originalNow = Date.now;
    let now = originalNow();
    let posts = 0;
    let reads = 0;
    Date.now = () => now;
    try {
      const client = new CodemodeClient({
        baseUrl: "https://api.example.test/codemode",
        token: "token",
        fetch: (async (input, init) => {
          const url = String(input);
          if (url.endsWith("/catalog")) return Response.json(catalog);
          if (init?.method === "POST") {
            posts += 1;
            return Response.json({
              operation: operation(
                operationId,
                catalog.digest,
                posts === 1 ? "running" : "outcome_unknown",
              ),
              dispatch: posts === 1 ? "accepted" : "terminal",
            });
          }
          reads += 1;
          now += 2_001;
          return Response.json(operation(operationId, catalog.digest, "running"));
        }) as typeof fetch,
        pollIntervalMs: 1,
      });

      await expect(
        client.call(definition.identity, { query: "hello" }, { operationId }),
      ).rejects.toMatchObject({
        name: "CodemodeOperationError",
        code: "tool_outcome_unknown",
      } satisfies Partial<CodemodeOperationError>);
      expect(posts).toBe(2);
      expect(reads).toBe(1);
    } finally {
      Date.now = originalNow;
    }
  });

  test("recovers a committed operation by id when the POST response is lost", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [definition],
    }).catalog;
    const operationId = "88888888-8888-4888-8888-888888888888";
    let posts = 0;
    let reads = 0;
    const client = new CodemodeClient({
      baseUrl: "https://api.example.test/codemode",
      token: "token",
      fetch: (async (input, init) => {
        const url = String(input);
        if (url.endsWith("/catalog")) return Response.json(catalog);
        if (init?.method === "POST") {
          posts += 1;
          throw new TypeError("response connection lost after commit");
        }
        reads += 1;
        return Response.json(operation(operationId, catalog.digest, "completed"));
      }) as typeof fetch,
      pollIntervalMs: 50,
    });
    expect(await client.call(definition.identity, { query: "hello" }, { operationId })).toEqual({
      content: [{ type: "text", text: "found" }],
    });
    expect(posts).toBe(1);
    expect(reads).toBe(1);
  });

  test("does not adopt an existing operation after a deterministic submission conflict", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [definition],
    }).catalog;
    const operationId = "89898989-8989-4989-8989-898989898989";
    let operationReads = 0;
    const client = new CodemodeClient({
      baseUrl: "https://api.example.test/codemode",
      token: "token",
      fetch: (async (input, init) => {
        if (String(input).endsWith("/catalog")) return Response.json(catalog);
        if (init?.method === "POST") {
          return Response.json(
            {
              error: {
                status: 409,
                code: "conflict",
                message: "Codemode operation id is already bound to a different request",
                retryable: false,
                outcomeUnknown: false,
                details: { code: "codemode_operation_conflict" },
              },
            },
            { status: 409 },
          );
        }
        operationReads += 1;
        return Response.json(operation(operationId, catalog.digest, "completed"));
      }) as typeof fetch,
    });

    await expect(
      client.call(definition.identity, { query: "hello" }, { operationId }),
    ).rejects.toMatchObject({
      name: "CodemodeTransportError",
      status: 409,
      remoteCode: "codemode_operation_conflict",
      outcomeUnknown: false,
    });
    expect(operationReads).toBe(0);
  });

  test("recovers the exact bound operation when a deterministic wake notification fails", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [definition],
    }).catalog;
    const operationId = "89898989-8989-4989-8989-898989898988";
    const originalNow = Date.now;
    let now = originalNow();
    let posts = 0;
    let reads = 0;
    Date.now = () => now;
    try {
      const client = new CodemodeClient({
        baseUrl: "https://api.example.test/codemode",
        token: "token",
        fetch: (async (input, init) => {
          const url = String(input);
          if (url.endsWith("/catalog")) return Response.json(catalog);
          if (init?.method === "POST") {
            posts += 1;
            if (posts === 1) {
              return Response.json({
                operation: operation(operationId, catalog.digest, "queued"),
                dispatch: "accepted",
              });
            }
            return Response.json(
              {
                error: {
                  code: "conflict",
                  message: "Codemode execution attempt is no longer active",
                  retryable: false,
                  outcomeUnknown: false,
                  details: { code: "codemode_inactive_attempt" },
                },
              },
              { status: 409 },
            );
          }
          reads += 1;
          if (reads === 1) {
            now += 2_001;
            return Response.json(operation(operationId, catalog.digest, "queued"));
          }
          return Response.json(operation(operationId, catalog.digest, "completed"));
        }) as typeof fetch,
        pollIntervalMs: 1,
      });

      expect(await client.call(definition.identity, { query: "hello" }, { operationId })).toEqual({
        content: [{ type: "text", text: "found" }],
      });
      expect(posts).toBe(2);
      expect(reads).toBe(2);
    } finally {
      Date.now = originalNow;
    }
  });

  test("reports outcome unknown with the operation id when wake recovery is unavailable", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [definition],
    }).catalog;
    const originalNow = Date.now;
    let now = originalNow();
    let operationId: string | null = null;
    let posts = 0;
    let reads = 0;
    Date.now = () => now;
    try {
      const client = new CodemodeClient({
        baseUrl: "https://api.example.test/codemode",
        token: "token",
        fetch: (async (input, init) => {
          const url = String(input);
          if (url.endsWith("/catalog")) return Response.json(catalog);
          if (init?.method === "POST") {
            posts += 1;
            const body = JSON.parse(String(init.body)) as { operationId: string };
            operationId ??= body.operationId;
            if (posts === 1) {
              return Response.json({
                operation: operation(operationId, catalog.digest, "queued"),
                dispatch: "accepted",
              });
            }
            return Response.json(
              {
                error: {
                  code: "conflict",
                  message: "Codemode execution attempt is no longer active",
                  retryable: false,
                  outcomeUnknown: false,
                  details: { code: "codemode_inactive_attempt" },
                },
              },
              { status: 409 },
            );
          }
          reads += 1;
          if (reads === 1) {
            now += 2_001;
            return Response.json(operation(operationId!, catalog.digest, "queued"));
          }
          throw new TypeError("journal read unavailable");
        }) as typeof fetch,
        pollIntervalMs: 1,
      });

      let caught: unknown;
      try {
        await client.call(definition.identity, { query: "hello" });
      } catch (error) {
        caught = error;
      }
      const recoveredOperationId = String((caught as CodemodeTransportError).details?.operationId);
      if (!operationId) throw new Error("missing generated operation id");
      expect(caught).toMatchObject({
        name: "CodemodeTransportError",
        remoteCode: "codemode_operation_recovery_unavailable",
        retryable: true,
        outcomeUnknown: true,
        details: { operationId: expect.any(String) },
      });
      expect(recoveredOperationId).toBe(operationId);
      expect(operationId).toMatch(/^[0-9a-f-]{36}$/u);
      expect(posts).toBe(2);
      expect(reads).toBe(2);
    } finally {
      Date.now = originalNow;
    }
  });

  test("rejects a mismatched operation recovered after an ambiguous POST failure", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [definition],
    }).catalog;
    const operationId = "90909090-9090-4090-8090-909090909090";
    let operationReads = 0;
    const client = new CodemodeClient({
      baseUrl: "https://api.example.test/codemode",
      token: "token",
      fetch: (async (input, init) => {
        if (String(input).endsWith("/catalog")) return Response.json(catalog);
        if (init?.method === "POST") {
          throw new TypeError("response connection lost after commit");
        }
        operationReads += 1;
        return Response.json({
          ...operation(operationId, catalog.digest, "completed"),
          identity: { serverId: "docs", toolName: "different" },
        });
      }) as typeof fetch,
    });

    await expect(
      client.call(definition.identity, { query: "hello" }, { operationId }),
    ).rejects.toMatchObject({
      name: "CodemodeTransportError",
      status: 409,
      remoteCode: "codemode_operation_conflict",
      retryable: false,
      outcomeUnknown: false,
    });
    expect(operationReads).toBe(1);
  });

  test("refreshes and re-resolves one stale path before operation creation", async () => {
    const originalDefinition = {
      ...definition,
      codemodePath: ["docs", "search"],
    };
    const currentDefinition = {
      ...definition,
      identity: { serverId: "docs", toolName: "search_v2" },
      modelName: "docs__search_v2",
      codemodePath: ["docs", "search"],
    };
    const originalCatalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [originalDefinition],
    }).catalog;
    const currentCatalog = createAttemptToolEnvironment({
      scope,
      generation: 2,
      definitions: [currentDefinition],
    }).catalog;
    const operationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let catalogReads = 0;
    const submissions: Array<Record<string, unknown>> = [];
    const client = new CodemodeClient({
      baseUrl: "https://api.example.test/codemode",
      token: "token",
      fetch: (async (input, init) => {
        if (String(input).endsWith("/catalog")) {
          catalogReads += 1;
          return Response.json(catalogReads === 1 ? originalCatalog : currentCatalog);
        }
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        submissions.push(body);
        if (submissions.length === 1) {
          return Response.json(
            {
              error: {
                status: 409,
                code: "conflict",
                message: "Codemode tool catalog is stale for the active execution attempt",
                retryable: true,
                details: { code: "codemode_catalog_stale" },
              },
            },
            { status: 409 },
          );
        }
        return Response.json({
          operation: {
            ...operation(operationId, currentCatalog.digest, "completed"),
            identity: currentDefinition.identity,
          },
          dispatch: "terminal",
        });
      }) as typeof fetch,
    });

    expect(await client.callPath(["docs", "search"], { query: "hello" }, { operationId })).toEqual({
      content: [{ type: "text", text: "found" }],
    });
    expect(catalogReads).toBe(2);
    expect(submissions).toEqual([
      expect.objectContaining({
        operationId,
        catalogDigest: originalCatalog.digest,
        identity: originalDefinition.identity,
      }),
      expect.objectContaining({
        operationId,
        catalogDigest: currentCatalog.digest,
        identity: currentDefinition.identity,
      }),
    ]);
  });

  test("an abort stops observation without sending server cancellation", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [definition],
    }).catalog;
    const controller = new AbortController();
    const operationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    let markCreated!: () => void;
    const created = new Promise<void>((resolve) => {
      markCreated = resolve;
    });
    const requests: Array<{ method: string; url: string }> = [];
    const client = new CodemodeClient({
      baseUrl: "https://api.example.test/codemode",
      token: "token",
      fetch: (async (input, init) => {
        const method = init?.method ?? "GET";
        requests.push({ method, url: String(input) });
        if (String(input).endsWith("/catalog")) return Response.json(catalog);
        markCreated();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }) as typeof fetch,
    });
    const call = client.call(
      definition.identity,
      { query: "hello" },
      { operationId, signal: controller.signal },
    );
    await created;
    controller.abort(new DOMException("Caller stopped observing", "AbortError"));
    await expect(call).rejects.toMatchObject({ name: "AbortError" });
    expect(requests).toEqual([
      { method: "GET", url: "https://api.example.test/codemode/catalog" },
      { method: "POST", url: "https://api.example.test/codemode/calls" },
    ]);
  });

  test("resubmits and re-reads the same operation after a known-outcome contention 503", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [definition],
    }).catalog;
    const contention = () =>
      Response.json(
        {
          error: {
            status: 503,
            code: "upstream_unavailable",
            message: "Opengeni hit transient database contention. Retry shortly.",
            retryable: true,
            outcomeUnknown: false,
            details: { code: "DATABASE_CONTENTION", sqlState: "40P01" },
          },
        },
        { status: 503 },
      );
    const postedIds: string[] = [];
    let reads = 0;
    const client = new CodemodeClient({
      baseUrl: "https://api.example.test/codemode",
      token: "token",
      fetch: (async (input, init) => {
        if (String(input).endsWith("/catalog")) return Response.json(catalog);
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { operationId: string };
          postedIds.push(body.operationId);
          if (postedIds.length === 1) return contention();
          return Response.json({
            operation: operation(body.operationId, catalog.digest, "queued"),
            dispatch: "accepted",
          });
        }
        reads += 1;
        if (reads === 1) return contention();
        return Response.json(operation(postedIds[0]!, catalog.digest, "completed"));
      }) as typeof fetch,
      pollIntervalMs: 1,
    });

    expect(await client.call(definition.identity, { query: "hello" })).toEqual({
      content: [{ type: "text", text: "found" }],
    });
    expect(postedIds).toHaveLength(2);
    expect(new Set(postedIds).size).toBe(1);
    expect(reads).toBe(2);
  });

  test("does not blindly resubmit after an outcome-unknown 5xx", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [definition],
    }).catalog;
    let posts = 0;
    const client = new CodemodeClient({
      baseUrl: "https://api.example.test/codemode",
      token: "token",
      fetch: (async (input, init) => {
        if (String(input).endsWith("/catalog")) return Response.json(catalog);
        if (init?.method === "POST") {
          posts += 1;
          return Response.json(
            {
              error: {
                status: 503,
                code: "upstream_unavailable",
                message: "The workspace is temporarily unavailable. Retry shortly.",
                retryable: true,
                outcomeUnknown: true,
              },
            },
            { status: 503 },
          );
        }
        return Response.json(
          { error: { status: 404, code: "not_found", message: "Codemode operation not found" } },
          { status: 404 },
        );
      }) as typeof fetch,
      pollIntervalMs: 1,
    });
    await expect(client.call(definition.identity, { query: "hello" })).rejects.toMatchObject({
      remoteCode: "codemode_operation_recovery_unavailable",
    });
    expect(posts).toBe(1);
  });

  test("asks again while the attempt catalog is not stored yet", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [definition],
    }).catalog;
    let catalogRequests = 0;
    const notReady = () =>
      Response.json(
        {
          error: {
            status: 409,
            code: "conflict",
            message: "Codemode tool catalog is not ready for the active execution attempt",
            retryable: true,
            outcomeUnknown: false,
            details: { code: "codemode_catalog_not_ready" },
          },
        },
        { status: 409 },
      );
    const client = new CodemodeClient({
      baseUrl: "https://api.example.test/codemode",
      token: "token",
      fetch: (async (input) => {
        if (!String(input).endsWith("/catalog")) throw new Error("unexpected request");
        catalogRequests += 1;
        return catalogRequests < 3 ? notReady() : Response.json(catalog);
      }) as typeof fetch,
    });
    expect((await client.catalog()).digest).toBe(catalog.digest);
    expect(catalogRequests).toBe(3);

    // Any other refusal is not retried.
    let staleRequests = 0;
    const stale = new CodemodeClient({
      baseUrl: "https://api.example.test/codemode",
      token: "token",
      fetch: (async (_input) => {
        staleRequests += 1;
        return Response.json(
          {
            error: {
              code: "conflict",
              message: "stale",
              retryable: true,
              details: { code: "codemode_catalog_stale" },
            },
          },
          { status: 409 },
        );
      }) as typeof fetch,
    });
    await expect(stale.catalog()).rejects.toBeInstanceOf(CodemodeTransportError);
    expect(staleRequests).toBe(1);
  });

  test("does not ask again when the API already waited most of the budget", async () => {
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    let catalogRequests = 0;
    const client = new CodemodeClient({
      baseUrl: "https://api.example.test/codemode",
      token: "token",
      fetch: (async (_input) => {
        catalogRequests += 1;
        // The API held the request for its full wait before answering not-ready.
        now += 25_000;
        return Response.json(
          {
            error: {
              status: 409,
              code: "conflict",
              message: "Codemode tool catalog is not ready for the active execution attempt",
              retryable: true,
              outcomeUnknown: false,
              details: { code: "codemode_catalog_not_ready" },
            },
          },
          { status: 409 },
        );
      }) as typeof fetch,
    });
    try {
      await expect(client.catalog()).rejects.toMatchObject({
        remoteCode: "codemode_catalog_not_ready",
      });
      expect(catalogRequests).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });

  test("exposes stable structured transport codes without changing error identity", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [definition],
    }).catalog;
    const client = new CodemodeClient({
      baseUrl: "https://api.example.test/codemode",
      token: "token",
      fetch: (async (input) => {
        if (String(input).endsWith("/catalog")) return Response.json(catalog);
        return Response.json(
          {
            error: {
              status: 409,
              code: "conflict",
              message: "Codemode tool catalog is stale for the active execution attempt",
              retryable: true,
              outcomeUnknown: false,
              details: { code: "codemode_catalog_stale" },
            },
          },
          { status: 409 },
        );
      }) as typeof fetch,
    });
    let caught: unknown;
    try {
      await client.call(definition.identity, { query: "hello" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CodemodeTransportError);
    expect(caught).toMatchObject({
      name: "CodemodeTransportError",
      code: "codemode_transport_error",
      remoteCode: "codemode_catalog_stale",
      status: 409,
      retryable: true,
      outcomeUnknown: false,
    });
  });

  test("a bearer refused as a stale caller is never sent again; a renewed bearer is", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [definition],
    }).catalog;
    let bearer = "ended-attempt-bearer";
    const requests: string[] = [];
    const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("authorization") ?? "";
      requests.push(`${new URL(String(input)).pathname} ${authorization}`);
      if (authorization === "Bearer ended-attempt-bearer")
        return Response.json(
          {
            error: {
              status: 403,
              code: "forbidden",
              message: "The agent attempt credential is no longer valid",
              retryable: false,
              details: { code: "agent_attempt_caller_stale" },
            },
          },
          { status: 403 },
        );
      return Response.json(catalog);
    }) as typeof fetch;
    const client = new CodemodeClient({
      baseUrl: "https://api.example.test/codemode",
      token: () => bearer,
      fetch: fetchStub,
    });
    // A program that keeps calling (a loop, a Site preview polling its
    // catalog) gets the same permanent refusal without reaching the API.
    const tools = createCodemodeTools(() => client);
    for (let index = 0; index < 20; index += 1) {
      const caught = await (index % 2 ? client.catalog() : tools.docs!.search!({ query: "x" }))
        .then(() => null)
        .catch((error: unknown) => error);
      expect(isCodemodeCallerStaleError(caught)).toBe(true);
      expect(caught).toMatchObject({ status: 403, retryable: false });
    }
    expect(requests).toEqual(["/codemode/catalog Bearer ended-attempt-bearer"]);
    // A program that builds a fresh client per retry is refused locally too.
    const fresh = new CodemodeClient({
      baseUrl: "https://api.example.test/codemode",
      token: "ended-attempt-bearer",
      fetch: fetchStub,
    });
    expect(isCodemodeCallerStaleError(await fresh.catalog().catch((error) => error))).toBe(true);
    expect(requests).toHaveLength(1);

    bearer = "renewed-attempt-bearer";
    expect((await client.catalog()).digest).toBe(catalog.digest);
    expect(requests).toHaveLength(2);
  });

  test("a bearer refused with 401 is never sent again, also from another process", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [definition],
    }).catalog;
    const root = await mkdtemp(join(tmpdir(), "opengeni-codemode-refusals-"));
    try {
      const requests: string[] = [];
      const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get("authorization") ?? "";
        requests.push(`${new URL(String(input)).pathname} ${authorization}`);
        if (authorization === "Bearer live-bearer") return Response.json(catalog);
        return Response.json(
          {
            error: {
              status: 401,
              code: "unauthenticated",
              message: "authentication required",
              details: { code: "credential_invalid" },
            },
          },
          { status: 401 },
        );
      }) as typeof fetch;
      const baseUrl = "https://api.example.test/refused-401/codemode";
      const store = temporaryCodemodeRefusedBearerStore(root);
      const client = new CodemodeClient({
        baseUrl,
        token: "expired-bearer",
        fetch: fetchStub,
        refusedBearers: store,
      });
      for (let index = 0; index < 5; index += 1) {
        expect(await client.catalog().catch((error: unknown) => error)).toMatchObject({
          status: 401,
          remoteCode: "credential_invalid",
          message: "authentication required",
        });
      }
      expect(requests).toHaveLength(1);
      const key = codemodeRefusedBearerKey(`${baseUrl}/`, "expired-bearer");
      expect(await store.read(key)).toEqual({
        status: 401,
        code: "credential_invalid",
        message: "authentication required",
      });
      const markerDirectory = (await readdir(root))[0]!;
      const marker = await readFile(join(root, markerDirectory, key), "utf8");
      expect(marker).not.toContain("expired-bearer");
      if (process.getuid) {
        expect((await stat(join(root, markerDirectory))).mode & 0o777).toBe(0o700);
        expect((await stat(join(root, markerDirectory, key))).mode & 0o777).toBe(0o600);
      }

      // Another process only has the marker, not this process's memory.
      const otherProcessKey = codemodeRefusedBearerKey(baseUrl, "other-process-bearer");
      await store.record(otherProcessKey, {
        status: 403,
        code: "agent_attempt_caller_stale",
        message: "This process's tool access belongs to a turn attempt that is no longer active.",
      });
      const fresh = new CodemodeClient({
        baseUrl,
        token: "other-process-bearer",
        fetch: fetchStub,
        refusedBearers: temporaryCodemodeRefusedBearerStore(root),
      });
      expect(isCodemodeCallerStaleError(await fresh.catalog().catch((error) => error))).toBe(true);
      expect(requests).toHaveLength(1);

      // Refusals that can clear are never remembered, and a live bearer is sent.
      await store.record(codemodeRefusedBearerKey(baseUrl, "live-bearer"), {
        status: 403,
        code: "missing_permission",
        message: "missing permission",
      });
      const live = new CodemodeClient({
        baseUrl,
        token: "live-bearer",
        fetch: fetchStub,
        refusedBearers: store,
      });
      expect((await live.catalog()).digest).toBe(catalog.digest);
      expect(requests).toHaveLength(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("the refusal memory ignores a directory or marker it does not privately own", async () => {
    // agent/crates/opengeni-agent/src/codemode.rs pins the same vector: both
    // command-line clients read and write the same markers.
    expect(
      codemodeRefusedBearerKey(
        "https://api.example.test/v1/workspaces/ws/codemode",
        "attempt-bearer",
      ),
    ).toBe("13e7038274c51ab79fbb2cb6d04668e68bd7ffbb177d983532b526691d4ae784");
    if (!process.getuid) return;
    const root = await mkdtemp(join(tmpdir(), "opengeni-codemode-refusals-"));
    try {
      const store = temporaryCodemodeRefusedBearerStore(root);
      const key = codemodeRefusedBearerKey("https://api.example.test", "bearer");
      const refusal = { status: 401, message: "authentication required" };
      await store.record(key, refusal);
      expect(await store.read(key)).toEqual(refusal);
      const directory = join(root, (await readdir(root))[0]!);
      await chmod(directory, 0o755);
      expect(await store.read(key)).toBeNull();
      await chmod(directory, 0o700);
      // An expired marker is dropped.
      const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
      await utimes(join(directory, key), old, old);
      expect(await store.read(key)).toBeNull();
      expect(await readdir(directory)).toEqual([]);
      // A symlinked directory is never trusted.
      const elsewhere = await mkdtemp(join(tmpdir(), "opengeni-codemode-refusals-target-"));
      const linkedRoot = await mkdtemp(join(tmpdir(), "opengeni-codemode-refusals-linked-"));
      try {
        await chmod(elsewhere, 0o700);
        await symlink(
          elsewhere,
          join(linkedRoot, `${CODEMODE_REFUSED_BEARER_DIRECTORY_PREFIX}${process.getuid()}`),
        );
        const linked = temporaryCodemodeRefusedBearerStore(linkedRoot);
        await linked.record(key, refusal);
        expect(await readdir(elsewhere)).toEqual([]);
        expect(await linked.read(key)).toBeNull();
      } finally {
        await rm(elsewhere, { recursive: true, force: true });
        await rm(linkedRoot, { recursive: true, force: true });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("calls the exact catalog identity through a lazy namespace without parsing wire names", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [definition],
    }).catalog;
    const operationId = "99999999-9999-4999-8999-999999999999";
    const calls: Array<Record<string, unknown>> = [];
    const client = new CodemodeClient({
      baseUrl: "https://api.example.test/codemode",
      token: "token",
      fetch: (async (input, init) => {
        if (String(input).endsWith("/catalog")) return Response.json(catalog);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push(body);
        return Response.json({
          operation: operation(operationId, catalog.digest, "completed"),
          dispatch: "terminal",
        });
      }) as typeof fetch,
    });
    const tools = createCodemodeTools(() => client);

    expect(await tools.docs!.search!({ query: "hello" }, { operationId })).toEqual({
      content: [{ type: "text", text: "found" }],
    });
    expect(calls).toEqual([
      expect.objectContaining({
        operationId,
        identity: definition.identity,
        arguments: { query: "hello" },
      }),
    ]);
    const docs = tools.docs;
    await expect(Promise.resolve(docs)).resolves.toBe(docs);
  });

  test("rejects an unknown lazy namespace before submitting a call", async () => {
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [definition],
    }).catalog;
    let posts = 0;
    const client = new CodemodeClient({
      baseUrl: "https://api.example.test/codemode",
      token: "token",
      fetch: (async (input) => {
        if (String(input).endsWith("/catalog")) return Response.json(catalog);
        posts += 1;
        throw new Error("unexpected request");
      }) as typeof fetch,
    });

    await expect(createCodemodeTools(() => client).docs!.missing!()).rejects.toMatchObject({
      code: "tool_not_found",
    });
    expect(posts).toBe(0);
  });

  test("returns declared structured content and raises a typed tool error", async () => {
    const typedDefinition: AttemptToolDefinition = {
      ...definition,
      outputSchema: {
        type: "object",
        properties: { count: { type: "integer" } },
        required: ["count"],
        additionalProperties: false,
      },
    };
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [typedDefinition],
    }).catalog;
    let shouldFail = false;
    const client = new CodemodeClient({
      baseUrl: "https://api.example.test/codemode",
      token: "token",
      fetch: (async (input, init) => {
        if (String(input).endsWith("/catalog")) return Response.json(catalog);
        const body = JSON.parse(String(init?.body)) as { operationId: string };
        const value = operation(body.operationId, catalog.digest, "completed");
        return Response.json({
          operation: {
            ...value,
            result: shouldFail
              ? {
                  content: [{ type: "text", text: "Nope" }],
                  structuredContent: {
                    error: { code: "not_ready", message: "Not ready", retryable: true },
                  },
                  isError: true,
                }
              : { content: [], structuredContent: { count: 3 } },
          },
          dispatch: "terminal",
        });
      }) as typeof fetch,
    });
    const tools = createCodemodeTools(() => client);

    expect(await tools.docs!.search!()).toEqual({ count: 3 });
    shouldFail = true;
    await expect(tools.docs!.search!()).rejects.toMatchObject({
      name: "CodemodeToolCallError",
      code: "not_ready",
      retryable: true,
    } satisfies Partial<CodemodeToolCallError>);
  });

  test("keeps raw image blocks and gives typed calls local image paths with original content", async () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X9p8AAAAASUVORK5CYII=",
      "base64",
    );
    const structuredContent = { count: 1, images: ["server-owned-key"] };
    const content = [
      { type: "text" as const, text: "one image" },
      { type: "image" as const, data: png.toString("base64"), mimeType: "image/png" },
      { type: "resource_link" as const, name: "source", uri: "https://example.test/source" },
    ];
    const typedDefinition: AttemptToolDefinition = {
      ...definition,
      outputSchema: {
        type: "object",
        properties: {
          count: { type: "integer" },
          images: { type: "array", items: { type: "string" } },
        },
        required: ["count", "images"],
        additionalProperties: false,
      },
    };
    const catalog = createAttemptToolEnvironment({
      scope,
      generation: 1,
      definitions: [typedDefinition],
    }).catalog;
    const client = new CodemodeClient({
      baseUrl: "https://api.example.test/codemode",
      token: "token",
      fetch: (async (input, init) => {
        if (String(input).endsWith("/catalog")) return Response.json(catalog);
        const body = JSON.parse(String(init?.body)) as { operationId: string };
        return Response.json({
          operation: {
            ...operation(body.operationId, catalog.digest, "completed"),
            result: { content, structuredContent },
          },
          dispatch: "terminal",
        });
      }) as typeof fetch,
    });

    const raw = await client.callPath(["docs", "search"], { query: "hello" });
    expect(raw.content).toEqual(content);
    expect(raw.structuredContent).toEqual(structuredContent);
    const typed = (await createCodemodeTools(() => client).docs!.search!({ query: "hello" })) as {
      structuredContent: typeof structuredContent;
      images: Array<{ path: string; mimeType: string; sizeBytes: number }>;
      otherContent: unknown[];
    };
    try {
      expect(typed.structuredContent).toEqual(structuredContent);
      expect(typed.otherContent).toEqual([content[0], content[2]]);
      expect(typed.images).toHaveLength(1);
      expect(typed.images[0]).toMatchObject({ mimeType: "image/png", sizeBytes: png.length });
      expect(await readFile(typed.images[0]!.path)).toEqual(png);
      expect(JSON.stringify(typed)).not.toContain(png.toString("base64"));
    } finally {
      await rm(dirname(typed.images[0]!.path), { recursive: true, force: true });
    }
  });
});

test("waiting returns a compact handle; continuation observes without resubmission", async () => {
  const catalog = createAttemptToolEnvironment({
    scope,
    generation: 1,
    definitions: [definition],
  }).catalog;
  const operationId = crypto.randomUUID(),
    requestId = crypto.randomUUID();
  let posts = 0,
    reads = 0,
    approved = false;
  const client = new CodemodeClient({
    baseUrl: "https://tools.example.test/codemode",
    token: "fixture-token",
    fetch: (async (url, init) => {
      if (String(url).endsWith("/catalog")) return Response.json(catalog);
      if (init?.method === "POST") {
        posts++;
        const payload = JSON.parse(String(init.body));
        expect(payload.durableApproval).toBe(true);
        return Response.json({
          dispatch: "accepted",
          operation: {
            ...operation(operationId, catalog.digest, "queued"),
            state: "waiting_for_approval",
            durableApproval: true,
            approvalRequestId: requestId,
          },
        });
      }
      reads++;
      return Response.json({
        ...operation(operationId, catalog.digest, approved ? "completed" : "queued"),
        state: approved ? "completed" : "waiting_for_approval",
        durableApproval: true,
        approvalRequestId: requestId,
      });
    }) as typeof fetch,
  });
  let receipt: unknown;
  try {
    await client.call(definition.identity, { query: "hello" }, { operationId });
  } catch (error) {
    receipt = error;
  }
  expect(receipt).toBeInstanceOf(CodemodeApprovalPendingError);
  expect(receipt).toMatchObject({
    operationId,
    approvalRequestId: requestId,
    code: "codemode_approval_pending",
  });
  expect(JSON.stringify(receipt)).not.toContain("arguments");
  expect(posts).toBe(1);
  expect(reads).toBe(0);
  expect(await client.status(operationId)).toMatchObject({ state: "waiting_for_approval" });
  await expect(client.resume(operationId)).rejects.toBeInstanceOf(CodemodeApprovalPendingError);
  approved = true;
  expect(await client.resume(operationId)).toMatchObject({ content: [{ text: "found" }] });
  expect(posts).toBe(1);
});

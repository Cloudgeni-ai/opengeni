import { afterEach, expect, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import { configureRuntimeMetricsHooks, prepareAgentTools } from "../src/index";

// A connect that ends after its turn was cancelled says nothing about the
// server: it is its own lifecycle outcome and logs no failure, so the strict
// connect-failure alert does not page for a person stopping their own turn.
// A timeout or a transport error before any cancellation is still a failure.

afterEach(() => configureRuntimeMetricsHooks(null));

const workspaceId = "22222222-2222-4222-8222-222222222222";
const FAILURE_CODES = ["mcp_connect_failed", "mcp_transport_failed"];

type Attempt = {
  outcomes: string[];
  failureLogs: string[];
  cancellationLogs: string[];
  rejected: boolean;
};

async function strictConnect(options: {
  optional?: boolean;
  setupTimeoutMs?: number;
  cancellationSignal?: AbortSignal;
  mcpFetchImpl: NonNullable<Parameters<typeof prepareAgentTools>[2]>["mcpFetchImpl"];
}): Promise<Attempt> {
  const attempt: Attempt = { outcomes: [], failureLogs: [], cancellationLogs: [], rejected: false };
  configureRuntimeMetricsHooks({
    onMcpLifecycle: (event) => {
      if (event.phase === "connect") attempt.outcomes.push(`${event.policy}:${event.outcome}`);
    },
  });
  const originalWarn = console.warn;
  const originalInfo = console.info;
  console.warn = (...args: unknown[]) => {
    const text = JSON.stringify(args, (_key, value: unknown) =>
      value instanceof Error ? { name: value.name, ...value } : value,
    );
    if (FAILURE_CODES.some((code) => text.includes(code))) attempt.failureLogs.push(text);
  };
  console.info = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("cancellation")) {
      attempt.cancellationLogs.push(args[0]);
    }
  };
  try {
    const prepared = await prepareAgentTools(
      testSettings({
        mcpServers: [
          {
            id: "acme",
            name: "Acme",
            // A public address literal: no DNS lookup, so the destination policy admits it.
            url: "https://1.1.1.1/mcp",
            cacheToolsList: false,
            ...(options.setupTimeoutMs === undefined
              ? {}
              : { setupTimeoutMs: options.setupTimeoutMs }),
          },
        ],
      }),
      [{ kind: "mcp", id: "acme", ...(options.optional ? { optional: true } : {}) }],
      {
        workspaceId,
        mcpFetchImpl: options.mcpFetchImpl,
        ...(options.cancellationSignal ? { cancellationSignal: options.cancellationSignal } : {}),
      },
    );
    await prepared.close();
  } catch {
    attempt.rejected = true;
  } finally {
    console.warn = originalWarn;
    console.info = originalInfo;
  }
  return attempt;
}

test("a strict connect ended by the turn's cancellation is cancelled, not failed", async () => {
  // The two ways a cancelled turn ends a connect still in flight: its request
  // is aborted, or the server refuses the attempt that is no longer current.
  for (const end of ["abort", "refuse"] as const) {
    const turn = new AbortController();
    const attempt = await strictConnect({
      cancellationSignal: turn.signal,
      mcpFetchImpl: async () => {
        turn.abort(new Error("turn cancelled"));
        if (end === "refuse") return new Response("attempt is stale", { status: 403 });
        throw new DOMException("The operation was aborted.", "AbortError");
      },
    });
    expect(attempt.rejected).toBe(true);
    expect(attempt.outcomes).toEqual(["strict:cancelled"]);
    expect(attempt.failureLogs).toEqual([]);
    expect(attempt.cancellationLogs).toContain("[mcp] connect ended by cancellation");
  }
});

test("an optional connect ended by the turn's cancellation is cancelled and not warned", async () => {
  const turn = new AbortController();
  const attempt = await strictConnect({
    optional: true,
    cancellationSignal: turn.signal,
    mcpFetchImpl: async () => {
      turn.abort(new Error("turn cancelled"));
      throw new DOMException("The operation was aborted.", "AbortError");
    },
  });
  expect(attempt.rejected).toBe(false);
  expect(attempt.outcomes).toEqual(["best_effort:cancelled"]);
  expect(attempt.failureLogs).toEqual([]);
});

test("a connect timeout or transport error before any cancellation is still failed", async () => {
  const transportError = async () => {
    throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  };
  // Never answers until the request is aborted; the setup timeout ends it.
  const hangs = async (_input: unknown, init?: RequestInit) =>
    await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(new DOMException("The operation was aborted.", "AbortError")),
      );
    });
  for (const [mcpFetchImpl, setupTimeoutMs] of [
    [transportError, undefined],
    [hangs, 50],
  ] as const) {
    const turn = new AbortController();
    const attempt = await strictConnect({
      cancellationSignal: turn.signal,
      mcpFetchImpl,
      ...(setupTimeoutMs === undefined ? {} : { setupTimeoutMs }),
    });
    expect(turn.signal.aborted).toBe(false);
    expect(attempt.rejected).toBe(true);
    expect(attempt.outcomes).toEqual(["strict:failed"]);
    expect(attempt.failureLogs.length).toBeGreaterThan(0);
  }
});

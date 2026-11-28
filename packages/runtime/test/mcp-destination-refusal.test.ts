import { afterEach, expect, mock, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import { configureRuntimeMetricsHooks, prepareAgentTools } from "../src/index";

afterEach(() => configureRuntimeMetricsHooks(null));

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

import { expect, spyOn, test } from "bun:test";
import {
  createObservability,
  mcpServerTelemetryKey,
  turnTelemetryKey,
} from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import { recordMcpToolListFailure } from "../src/observability-metrics/tool-preparation";

test("lost tool lists are counted by reason, and logged with a turn key that survives retries", async () => {
  const observability = createObservability(testSettings({ observabilityStructuredLogs: true }), {
    component: "worker",
  });
  const turn = { workspaceId: "raw-workspace", sessionId: "raw-session", turnId: "raw-turn" };
  const server = { serverId: "raw-server", origin: "customer" as const };
  const lines: string[] = [];
  const capture = (line?: unknown) => {
    lines.push(String(line));
  };
  const spies = (["log", "warn", "error"] as const).map((level) =>
    spyOn(console, level).mockImplementation(capture),
  );
  try {
    // Two attempts of one turn, then another turn.
    recordMcpToolListFailure(observability, turn, { ...server, reason: "other" });
    recordMcpToolListFailure(observability, turn, { ...server, reason: "other" });
    recordMcpToolListFailure(
      observability,
      { ...turn, turnId: "raw-turn-2" },
      { ...server, reason: "timeout" },
    );
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const key = turnTelemetryKey("raw-workspace", "raw-session", "raw-turn");
  expect(logged).toHaveLength(3);
  expect(logged[0]).toMatchObject({
    message: "mcp tool list unavailable",
    reason: "other",
    mcpServerOrigin: "customer",
    mcpServerKey: mcpServerTelemetryKey("raw-workspace", "raw-server"),
    turnKey: key,
  });
  expect(logged[1]!.turnKey).toBe(key);
  expect(new Set(logged.map((line) => line.turnKey)).size).toBe(2);
  expect(lines.join("\n")).not.toContain("raw-");

  const series = (await observability.prometheusMetrics())
    .split("\n")
    .filter((line) => line.startsWith("opengeni_mcp_tool_list_failures_total{"));
  expect(series).toHaveLength(2);
  expect(series.find((line) => line.includes('reason="other"'))).toEndWith(" 2");
  expect(series.find((line) => line.includes('reason="timeout"'))).toEndWith(" 1");
  expect(series.join("\n")).not.toMatch(/ltk_|msk_/);
  expect(series.join("\n")).not.toContain("raw-");
});

test("affected turns are counted per server, whatever order concurrent failures log in", () => {
  const observability = createObservability(testSettings({ observabilityStructuredLogs: true }), {
    component: "worker",
  });
  const fail = (serverId: string, turnId: string) =>
    recordMcpToolListFailure(
      observability,
      { workspaceId: "raw-workspace", sessionId: "raw-session", turnId },
      { serverId, reason: "other", origin: "platform" },
    );
  const lines: Record<string, unknown>[] = [];
  const warn = spyOn(console, "warn").mockImplementation((line?: unknown) => {
    lines.push(JSON.parse(String(line)) as Record<string, unknown>);
  });
  try {
    // Interleaved: `one` fails on two turns, the first of them twice (a retry).
    for (const [serverId, turnId] of [
      ["one", "turn-1"],
      ["two", "turn-2"],
      ["one", "turn-3"],
      ["two", "turn-1"],
      ["one", "turn-1"],
      ["three", "turn-4"],
    ] as const)
      fail(serverId, turnId);
  } finally {
    warn.mockRestore();
  }
  const turnsByServer = new Map<unknown, Set<unknown>>();
  for (const line of lines)
    turnsByServer.set(
      line.mcpServerKey,
      (turnsByServer.get(line.mcpServerKey) ?? new Set()).add(line.turnKey),
    );
  const affected = (serverId: string) =>
    turnsByServer.get(mcpServerTelemetryKey("raw-workspace", serverId))?.size;
  expect([affected("one"), affected("two"), affected("three")]).toEqual([2, 2, 1]);
});

import { expect, spyOn, test } from "bun:test";
import { createObservability, turnTelemetryKey } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import { recordMcpToolListFailure } from "../src/observability-metrics/tool-preparation";

test("lost tool lists are counted by reason, and logged with a turn key that survives retries", async () => {
  const observability = createObservability(testSettings({ observabilityStructuredLogs: true }), {
    component: "worker",
  });
  const turn = { workspaceId: "raw-workspace", sessionId: "raw-session", turnId: "raw-turn" };
  const lines: string[] = [];
  const capture = (line?: unknown) => {
    lines.push(String(line));
  };
  const spies = (["log", "warn", "error"] as const).map((level) =>
    spyOn(console, level).mockImplementation(capture),
  );
  try {
    // Two attempts of one turn, then another turn.
    recordMcpToolListFailure(observability, turn, { reason: "other", origin: "customer" });
    recordMcpToolListFailure(observability, turn, { reason: "other", origin: "customer" });
    recordMcpToolListFailure(
      observability,
      { ...turn, turnId: "raw-turn-2" },
      { reason: "timeout", origin: "customer" },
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
  expect(series.join("\n")).not.toContain("ltk_");
  expect(series.join("\n")).not.toContain("raw-");
});

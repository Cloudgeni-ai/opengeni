import { expect, test } from "bun:test";
import { createObservability } from "../src";

test("structured logs keep per-activity memory figures only as non-negative numbers", () => {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (line: string) => lines.push(line);
  try {
    const observability = createObservability(
      { observabilityStructuredLogs: true, serviceName: "opengeni", environment: "test" } as never,
      { component: "worker-control" },
    );
    observability.warn("worker activity raised process memory", {
      activity: "captureSandboxWorkspace",
      startRssBytes: 419_430_400,
      peakRssBytes: 3_460_300_800,
      peakRssGrowthBytes: 3_040_870_400,
      concurrentActivities: 2,
    });
    observability.warn("worker activity raised process memory", {
      startRssBytes: "419430400",
      peakRssBytes: -1,
      peakRssGrowthBytes: Number.NaN,
      concurrentActivities: "two",
    });
  } finally {
    console.warn = original;
  }
  const [kept, rejected] = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(kept).toMatchObject({
    activity: "captureSandboxWorkspace",
    startRssBytes: 419_430_400,
    peakRssBytes: 3_460_300_800,
    peakRssGrowthBytes: 3_040_870_400,
    concurrentActivities: 2,
  });
  for (const key of ["startRssBytes", "peakRssBytes", "peakRssGrowthBytes", "concurrentActivities"])
    expect(rejected).not.toHaveProperty(key);
});

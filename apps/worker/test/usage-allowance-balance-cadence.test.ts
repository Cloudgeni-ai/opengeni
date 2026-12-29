import { expect, setSystemTime, test } from "bun:test";
import { createObservability } from "@opengeni/observability";
import { testSettings } from "@opengeni/testing/settings";
import { internalMaintenanceCadences } from "../src/internal-maintenance";

test("a balance check that always throws keeps its age growing", async () => {
  const observability = createObservability(testSettings(), { component: "worker-control" });
  const db = {
    execute: async () => [{ granted: true }],
    transaction: async () => {
      throw new Error("statement timeout");
    },
  } as never;
  const [cadence] = await internalMaintenanceCadences({
    settings: testSettings(),
    observability,
    db,
    workflow: {} as never,
    jobs: ["usage-allowance-balance-check"],
  });
  expect(await cadence!.hasWork()).toBe(true);
  try {
    const start = Date.now();
    setSystemTime(start);
    await expect(cadence!.start()).rejects.toThrow("statement timeout");
    setSystemTime(start + 4 * 3_600_000);
    await expect(cadence!.start()).rejects.toThrow("statement timeout");
  } finally {
    setSystemTime();
  }
  expect(await observability.prometheusMetrics()).toMatch(
    /opengeni_usage_allowance_balance_round_age_seconds\{[^}]*\} 14400\b/u,
  );
});

import { expect, test } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import { createObservability } from "@opengeni/observability";
import { internalMaintenanceCadences } from "../src/internal-maintenance";

async function cadence(granted: boolean) {
  const queries: unknown[] = [];
  const [job] = await internalMaintenanceCadences({
    settings: testSettings(),
    observability: createObservability(testSettings(), { component: "test" }),
    db: {
      execute: async (query: unknown) => {
        queries.push(query);
        return [{ granted }];
      },
    } as never,
    workflow: {
      start: () => {
        throw new Error("no new workflow");
      },
    } as never,
    jobs: ["subscription-pool-notices"],
  });
  return { job: job!, queries };
}

test("the pool notice check stays idle until the runtime may run it, then asks only once", async () => {
  const withheld = await cadence(false);
  expect(withheld.job.periodMs).toBe(60_000);
  expect(await withheld.job.hasWork()).toBe(false);
  expect(await withheld.job.hasWork()).toBe(false);
  expect(withheld.queries).toHaveLength(2);

  const granted = await cadence(true);
  expect(await granted.job.hasWork()).toBe(true);
  expect(await granted.job.hasWork()).toBe(true);
  expect(granted.queries).toHaveLength(1);
});

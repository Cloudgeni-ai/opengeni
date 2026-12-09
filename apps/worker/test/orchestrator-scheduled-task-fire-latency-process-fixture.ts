import { createDb } from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import { openPostgresWorkerJobs } from "../src/orchestrator/jobs/worker-jobs";

// Another control worker process for the fire-latency test: the worker's own
// job entry with the test's stub activities. It prints "ready" once its lanes
// and tick run, and closes when its standard input ends.

const appUrl = process.env.OPENGENI_FIRE_LATENCY_APP_URL;
const schema = process.env.OPENGENI_FIRE_LATENCY_SCHEMA;
if (!appUrl || !schema) throw new Error("OPENGENI_FIRE_LATENCY_APP_URL and _SCHEMA are required");

const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
const client = createDb(appUrl, { max: 10, searchPath: schema });
const worker = (await openPostgresWorkerJobs({
  settings: testSettings({ databaseUrl: appUrl, dbSchema: schema }),
  engines: {
    primary: "postgres",
    temporal: false,
    postgres: true,
    postgresDrainNeedsMarker: false,
  },
  db: client.db,
  role: "control",
  observability: quiet as never,
}))!;
await worker.run({
  reserveScheduledTaskStartSlot: async () => ({ delayMs: 0 }),
  dispatchScheduledTaskRun: async () => undefined,
  recordScheduledTaskDispatchFailure: async () => undefined,
});
console.log("ready");
for await (const _ of Bun.stdin.stream()) {
  // Wait for the parent to close standard input.
}
await worker.close();
await client.close();
process.exit(0);

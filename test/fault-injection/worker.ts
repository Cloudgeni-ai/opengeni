import { dbSearchPath, getSettings } from "@opengeni/config";
import { createDb, databasePasswordFileOptions, databasePoolOptions } from "@opengeni/db";
import { createNatsEventBus } from "@opengeni/events";
import { createObservability } from "@opengeni/observability";
import { createProductionAgentRuntime } from "@opengeni/runtime";
import { createOpenGeniWorkerService } from "@opengeni/worker-bundle";
import { Ledger, LedgerModel } from "./ledger-model";

/**
 * A real Opengeni worker process (control or turn role) for the
 * fault-injection harness: the production worker service
 * (`createOpenGeniWorkerService`, as `apps/worker` runs it, with its
 * orchestrator runtime, pg-boss job lanes, schedule tick and maintenance
 * cadences), with the ledger model in place of a provider and without the
 * worker's HTTP listener (several workers share one host). Configuration
 * comes only from the environment the harness sets: FAULT_LEDGER_DIR and
 * FAULT_PROC name this process's ledger file.
 */
const settings = getSettings();
const role = process.env.OPENGENI_WORKER_ROLE;
if (role !== "control" && role !== "turn") {
  throw new Error("OPENGENI_WORKER_ROLE must be 'control' or 'turn'");
}
const ledgerDir = process.env.FAULT_LEDGER_DIR;
if (!ledgerDir) throw new Error("FAULT_LEDGER_DIR is required");
const ledger = new Ledger(ledgerDir, process.env.FAULT_PROC ?? `${role}-${process.pid}`);
ledger.write({ ev: "process.start" });

const searchPath = dbSearchPath(settings);
const dbClient = createDb(settings.databaseUrl, {
  ...(searchPath ? { searchPath } : {}),
  rlsStrategy: settings.rlsStrategy,
  ...databasePoolOptions(settings),
  ...databasePasswordFileOptions(settings),
});
const bus = await createNatsEventBus(settings.natsUrl);
const observability = createObservability(settings, { component: `fault-worker-${role}` });
const service = await createOpenGeniWorkerService({
  role,
  settings,
  http: false,
  terminateWorker: () => process.exit(1),
  activityDependencies: {
    settings,
    db: dbClient.db,
    bus,
    observability,
    runtime: createProductionAgentRuntime({ model: new LedgerModel(ledger) }),
  },
});

console.log(`fault worker ${role} ready on ${settings.temporalTaskQueue}`);
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => service.drain(signal));
}
try {
  await service.run();
} finally {
  await Promise.allSettled([bus.close(), dbClient.close()]);
}
process.exit(0);

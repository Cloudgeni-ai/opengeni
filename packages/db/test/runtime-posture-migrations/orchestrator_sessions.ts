import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Postgres orchestrator: session leases and turn dispatches (full DML) and the
 * cutover marker (read, insert, update). */
export default {
  migration: "1877_orchestrator_sessions",
  forceRls: { fullDml: 2, readInsertUpdate: 1 },
} satisfies RuntimePostureMigration;

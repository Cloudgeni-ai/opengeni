import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Postgres-orchestrator schedule state per scheduled task and its claim rows: two full-DML FORCE-RLS tables. */
export default {
  migration: "1875_scheduled_task_orchestration",
  forceRls: { fullDml: 2 },
} satisfies RuntimePostureMigration;

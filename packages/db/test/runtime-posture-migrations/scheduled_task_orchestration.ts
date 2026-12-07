import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Postgres-orchestrator schedule state per scheduled task: one full-DML FORCE-RLS table. */
export default {
  migration: "1875_scheduled_task_orchestration",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

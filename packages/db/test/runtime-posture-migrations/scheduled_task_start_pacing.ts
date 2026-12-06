import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Scheduled start pacing: one content-free full-DML FORCE-RLS table. */
export default {
  migration: "1704_scheduled_task_start_pacing",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

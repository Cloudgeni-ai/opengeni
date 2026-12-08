import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Per-schedule fire claims: one content-free full-DML FORCE-RLS table. */
export default {
  migration: "1894_scheduled_task_fire_state",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

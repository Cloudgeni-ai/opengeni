import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** How far the last search for task news had seen: one full-DML FORCE-RLS table. */
export default {
  migration: "2288_agent_task_searches",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

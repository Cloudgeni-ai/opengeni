import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Tasks for agents: five full-DML FORCE-RLS tables, and the log, which is
 * only added to. */
export default {
  migration: "2285_agent_tasks",
  forceRls: { fullDml: 5, readInsert: 1 },
} satisfies RuntimePostureMigration;

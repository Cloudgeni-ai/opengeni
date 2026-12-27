import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Tasks for agents: four full-DML FORCE-RLS tables, and the log and what
 * chats were told, which are only added to. */
export default {
  migration: "2285_agent_tasks",
  forceRls: { fullDml: 4, readInsert: 2 },
} satisfies RuntimePostureMigration;

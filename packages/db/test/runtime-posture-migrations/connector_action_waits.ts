import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Actions whose approval outlives the turn that asked: one full-DML FORCE-RLS table. */
export default {
  migration: "2325_connector_action_waits",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Deleted sessions and their turns: two FORCE-RLS tables, read and insert only. */
export default {
  migration: "1871_deleted_session_usage_identity",
  forceRls: { readInsert: 2 },
} satisfies RuntimePostureMigration;

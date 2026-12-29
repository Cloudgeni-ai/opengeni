import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Sessions with full access in their own workspace: full DML, FORCE RLS. */
export default {
  migration: "2282_session_workspace_access",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

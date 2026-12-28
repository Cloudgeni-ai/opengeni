import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** People whose new sessions in a workspace start with full access in it: full DML, FORCE RLS. */
export default {
  migration: "2283_session_access_default",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

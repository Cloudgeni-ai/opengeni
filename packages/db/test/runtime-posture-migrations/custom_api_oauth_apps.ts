import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Custom API OAuth sign-in apps per workspace: one full-DML FORCE-RLS table. */
export default {
  migration: "2054_custom_api_oauth_apps",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

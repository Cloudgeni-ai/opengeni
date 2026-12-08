import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Server code grants to an app's principal: one append-only FORCE-RLS table. */
export default {
  migration: "1896_app_data_audience_and_server_grants",
  forceRls: { readInsert: 1 },
} satisfies RuntimePostureMigration;

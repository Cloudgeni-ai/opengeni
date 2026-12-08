import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** App sidebar badge change stamps, kept on record writes: full DML, FORCE RLS. */
export default {
  migration: "1726_site_data_badge_changes",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

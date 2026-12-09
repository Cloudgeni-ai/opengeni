import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** App sidebar badge matches, kept on record writes: full DML, FORCE RLS. */
export default {
  migration: "1725_app_sidebar_badges",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

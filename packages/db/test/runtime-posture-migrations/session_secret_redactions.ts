import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Fingerprints of saved secrets a session resolved: one read-insert FORCE-RLS table. */
export default {
  migration: "1921_session_secret_redactions",
  forceRls: { readInsert: 1 },
} satisfies RuntimePostureMigration;

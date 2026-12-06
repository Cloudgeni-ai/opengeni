import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Fingerprints of saved secrets a session resolved: one full-DML FORCE-RLS table. */
export default {
  migration: "1870_session_secret_redactions",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

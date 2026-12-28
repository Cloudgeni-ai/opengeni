import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Files with old model history, and how far each chat is stored: two full-DML FORCE-RLS tables. */
export default {
  migration: "2298_session_history_files",
  forceRls: { fullDml: 2 },
} satisfies RuntimePostureMigration;

import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Files with old technical events, and how far each chat is stored: two full-DML FORCE-RLS tables. */
export default {
  migration: "2302_session_event_files",
  forceRls: { fullDml: 2 },
} satisfies RuntimePostureMigration;

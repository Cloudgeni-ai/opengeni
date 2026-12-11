import type { RuntimePostureMigration } from "../runtime-posture-migrations";

export default {
  migration: "1890_session_opening_search",
  forceRls: { readInsertUpdate: 1 },
} satisfies RuntimePostureMigration;

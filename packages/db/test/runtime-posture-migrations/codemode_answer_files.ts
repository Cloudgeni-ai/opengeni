import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Files with the answers of finished code calls: one full-DML FORCE-RLS table. */
export default {
  migration: "2297_codemode_answer_files",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

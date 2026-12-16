import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** A person's own model picker choice: runtime reads and upserts, without deletion. */
export default {
  migration: "1998_model_picker_newest_versions_only",
  forceRls: { readInsertUpdate: 1 },
} satisfies RuntimePostureMigration;

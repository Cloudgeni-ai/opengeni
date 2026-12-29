import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** A person's own keyboard shortcuts: runtime reads and upserts, without deletion. */
export default {
  migration: "2155_user_keyboard_shortcuts",
  forceRls: { readInsertUpdate: 1 },
} satisfies RuntimePostureMigration;

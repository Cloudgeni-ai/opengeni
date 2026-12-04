import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** A person's own appearance settings: runtime reads and upserts, without deletion. */
export default {
  migration: "1722_user_appearance_preferences",
  forceRls: { readInsertUpdate: 1 },
} satisfies RuntimePostureMigration;

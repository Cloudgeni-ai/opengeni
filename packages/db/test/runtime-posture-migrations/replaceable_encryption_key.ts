import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** The derived hiding keys of replaced encryption keys: runtime-read-only, FORCE RLS. */
export default {
  migration: "2160_replaceable_encryption_key",
  forceRls: { readOnly: 1 },
} satisfies RuntimePostureMigration;

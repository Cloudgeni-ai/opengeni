import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Preference descriptor sets: one immutable descriptor list per initiating
 * human, written only by the snapshot definer; runtime SELECT, FORCE RLS. */
export default {
  migration: "2082_preference_registry_descriptor_sets",
  forceRls: { readOnly: 1 },
} satisfies RuntimePostureMigration;

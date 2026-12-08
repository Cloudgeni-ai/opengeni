import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Images pinned to a moment of a meeting: full DML, FORCE RLS. */
export default {
  migration: "1918_recording_images",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

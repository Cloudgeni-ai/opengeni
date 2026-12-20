import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** The deployment-wide lines that release parked turns at a pace: full DML under an open policy. */
export default {
  migration: "2056_capacity_release_lines",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

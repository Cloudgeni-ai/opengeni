import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** The deployment-wide line of turns waiting for sandbox capacity: full DML under an open policy. */
export default {
  migration: "2054_sandbox_capacity_gates",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

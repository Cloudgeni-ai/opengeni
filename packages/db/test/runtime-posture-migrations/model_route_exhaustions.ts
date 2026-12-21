import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Exhausted API-key model routes per organization: one content-free full-DML FORCE-RLS table. */
export default {
  migration: "2052_model_route_exhaustions",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

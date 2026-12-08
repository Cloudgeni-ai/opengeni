import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Postgres orchestrator: per-workspace engine selection (one full-DML FORCE-RLS table). */
export default {
  migration: "1889_orchestrator_workspace_engines",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

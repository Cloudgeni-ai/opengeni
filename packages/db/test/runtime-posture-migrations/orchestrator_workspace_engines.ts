import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Postgres orchestrator: per-workspace engine selection (one FORCE-RLS table the operator inserts into). */
export default {
  migration: "2016_orchestrator_workspace_engines",
  forceRls: { readUpdateDelete: 1 },
} satisfies RuntimePostureMigration;

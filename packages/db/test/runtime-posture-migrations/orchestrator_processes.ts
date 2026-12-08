import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Postgres orchestrator: the process registry that acknowledges workspace moves (one full-DML FORCE-RLS table). */
export default {
  migration: "1899_orchestrator_processes",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

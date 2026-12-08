import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** A deleted workspace's objects outside Postgres, awaiting removal: full DML, FORCE RLS. */
export default {
  migration: "1908_workspace_deletion_cleanup_outbox",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

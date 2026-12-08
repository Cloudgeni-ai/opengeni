import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Deployment-wide GitHub webhook reconciler position, per App: full DML under an open policy. */
export default {
  migration: "1892_github_webhook_reconciliations",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

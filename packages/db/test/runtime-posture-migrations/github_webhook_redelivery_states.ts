import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Per-delivery state of the GitHub webhook reconciler, with exact attempt ids: full DML under an open policy. */
export default {
  migration: "2020_github_webhook_redelivery_states",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

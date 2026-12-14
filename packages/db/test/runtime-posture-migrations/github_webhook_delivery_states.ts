import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Per-delivery state of the GitHub webhook reconciler: full DML under an open policy. */
export default {
  migration: "2011_github_webhook_delivery_states",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

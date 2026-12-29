import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** GitHub webhook deliveries acknowledged before they were recorded: full DML under an open policy. */
export default {
  migration: "2112_github_webhook_intake",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

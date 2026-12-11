import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Slack bot direct messages and their reply threads: full DML, FORCE RLS. */
export default {
  migration: "1922_slack_bot_direct_messages",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

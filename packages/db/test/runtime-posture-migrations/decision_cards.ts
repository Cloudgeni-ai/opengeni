import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Decision cards, their answers, places, alerts and settings: five full-DML
 * FORCE-RLS tables. */
export default {
  migration: "2143_decision_cards",
  forceRls: { fullDml: 5 },
} satisfies RuntimePostureMigration;

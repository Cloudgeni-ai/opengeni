import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** The system prompt and tool texts each live history and model of a session sends: full DML, FORCE RLS. */
export default {
  migration: "1931_session_prompt_epochs",
  forceRls: { fullDml: 1 },
} satisfies RuntimePostureMigration;

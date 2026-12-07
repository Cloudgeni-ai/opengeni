import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Personal instructions: revisions and heads, full DML, FORCE RLS (own subject only). */
export default {
  migration: "1723_personal_instructions_and_prompt_persona",
  forceRls: { fullDml: 2 },
} satisfies RuntimePostureMigration;

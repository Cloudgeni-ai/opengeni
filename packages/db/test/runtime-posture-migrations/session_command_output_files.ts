import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Files with old command output, their commands, and how far each chat is stored: three full-DML FORCE-RLS tables. */
export default {
  migration: "2319_session_command_output_files",
  forceRls: { fullDml: 3 },
} satisfies RuntimePostureMigration;

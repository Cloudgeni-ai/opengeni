import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Files with old tool calls, and how far each chat is stored: two full-DML FORCE-RLS tables. */
export default {
  migration: "2306_session_tool_call_files",
  forceRls: { fullDml: 2 },
} satisfies RuntimePostureMigration;

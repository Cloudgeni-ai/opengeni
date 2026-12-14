import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Session-list hints queued outside writers' transactions and the processes draining them (two full-DML FORCE-RLS tables). */
export default {
  migration: "2016_session_list_hints_leave_writer_transactions",
  forceRls: { fullDml: 2 },
} satisfies RuntimePostureMigration;

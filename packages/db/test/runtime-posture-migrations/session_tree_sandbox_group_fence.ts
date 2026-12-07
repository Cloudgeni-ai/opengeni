import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Deleted-tree sandbox group receipts are FORCE-RLS, read and insert only. */
export default {
  migration: "1879_session_tree_sandbox_group_fence",
  forceRls: { readInsert: 1 },
} satisfies RuntimePostureMigration;

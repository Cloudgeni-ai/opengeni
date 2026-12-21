import type { RuntimePostureMigration } from "../runtime-posture-migrations";

/** Organization instructions: immutable revisions, activation events and per-attempt
 * snapshots (read and insert) plus the active head (read, insert and update), all
 * FORCE RLS. */
export default {
  migration: "2077_organization_instruction_policy",
  forceRls: { readInsert: 3, readInsertUpdate: 1 },
} satisfies RuntimePostureMigration;

import { pgTable, primaryKey, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * The next free scheduled-start slot of each account (migration 1704), shared
 * by every control worker. FORCE RLS in the organization's account context.
 */
export const scheduledTaskStartPacing = pgTable(
  "scheduled_task_start_pacing",
  {
    // References managed_accounts (cascade) in the migration.
    accountId: uuid("account_id").notNull(),
    nextStartAt: timestamp("next_start_at", { withTimezone: true }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ name: "scheduled_task_start_pacing_pkey", columns: [table.accountId] }),
  }),
);

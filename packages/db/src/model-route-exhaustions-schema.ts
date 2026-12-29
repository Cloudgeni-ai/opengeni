import { pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * API-key model routes whose provider account refused requests as exhausted
 * (migration 2052), per organization and shared by every worker. FORCE RLS
 * in the organization's account context. See `model-route-exhaustions.ts`.
 */
export const modelRouteExhaustions = pgTable(
  "model_route_exhaustions",
  {
    // References managed_accounts (cascade) in the migration.
    accountId: uuid("account_id").notNull(),
    routeId: text("route_id").notNull(),
    scope: text("scope").notNull(),
    exhaustedAt: timestamp("exhausted_at", { withTimezone: true }).notNull(),
    probeAfter: timestamp("probe_after", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({
      name: "model_route_exhaustions_pkey",
      columns: [table.accountId, table.routeId],
    }),
  }),
);

import { bigint, doublePrecision, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Per sandbox backend, the line of turns parked because no sandbox host had
 * room (migration 2054). Deployment-wide, FORCE RLS under an open policy.
 * See `sandbox-capacity-gate.ts`.
 */
export const sandboxCapacityGates = pgTable("sandbox_capacity_gates", {
  backend: text("backend").primaryKey(),
  admittedThrough: bigint("admitted_through", { mode: "number" }).notNull(),
  advanceFrom: timestamp("advance_from", { withTimezone: true }).notNull(),
  baseRate: doublePrecision("base_rate").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

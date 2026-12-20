import { bigint, doublePrecision, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * The lines that release parked turns in order and at a pace (migration
 * 2056). Deployment-wide, FORCE RLS under an open policy. See
 * `capacity-release-line.ts`.
 */
export const capacityReleaseLines = pgTable("capacity_release_lines", {
  line: text("line").primaryKey(),
  issuedThrough: bigint("issued_through", { mode: "number" }).notNull(),
  admittedThrough: bigint("admitted_through", { mode: "number" }).notNull(),
  advanceFrom: timestamp("advance_from", { withTimezone: true }).notNull(),
  baseRate: doublePrecision("base_rate").notNull(),
  revision: bigint("revision", { mode: "number" }).notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

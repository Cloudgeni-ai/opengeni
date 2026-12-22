import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { managedAccounts } from "./accounts";
import { sessions } from "./sessions";

/**
 * An agent ringing a person's phones (1107): one row per call, from ringing
 * to its outcome. Answering opens the chat's voice call.
 */
export const agentCalls = pgTable(
  "agent_calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    calleeSubjectId: text("callee_subject_id").notNull(),
    callerSubjectId: text("caller_subject_id"),
    callerLabel: text("caller_label"),
    reason: text("reason").notNull(),
    state: text("state").notNull().default("ringing"),
    devices: integer("devices").notNull().default(0),
    ringUntil: timestamp("ring_until", { withTimezone: true }).notNull(),
    answeredBy: text("answered_by"),
    realtimeId: uuid("realtime_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (table) => ({
    session: index("agent_calls_session_idx").on(
      table.workspaceId,
      table.sessionId,
      table.createdAt.desc(),
    ),
    ringingCallee: index("agent_calls_ringing_callee_idx")
      .on(table.calleeSubjectId)
      .where(sql`${table.state} = 'ringing'`),
    ringingDeadline: index("agent_calls_ringing_deadline_idx")
      .on(table.ringUntil)
      .where(sql`${table.state} = 'ringing'`),
    stateCheck: check(
      "agent_calls_state_chk",
      sql`${table.state} in ('ringing', 'answered', 'declined', 'missed', 'cancelled')`,
    ),
  }),
);

/**
 * Phones a product embedding Opengeni rings for agent calls itself (1143_agent_call_host_phones):
 * how many of the person's phones, and whether teammates' agents may ring them.
 */
export const agentCallHostPhones = pgTable(
  "agent_call_host_phones",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    subjectId: text("subject_id").notNull(),
    phones: integer("phones").notNull(),
    teammates: boolean("teammates").notNull().default(false),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({ identity: primaryKey({ columns: [table.accountId, table.subjectId] }) }),
);

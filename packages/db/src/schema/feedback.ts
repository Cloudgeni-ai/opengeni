import {
  foreignKey,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { losslessCodecVersion, losslessText } from "../lossless-columns";
import { sessionTurns } from "./session-turns";
import { sessions } from "./sessions";
import { workspaces } from "./workspaces";

/** Immutable feedback, scoped to its submitting principal and optional session. */
export const feedbackSubmissions = pgTable(
  "feedback_submissions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    subjectId: text("subject_id").notNull(),
    principalKind: text("principal_kind"),
    idempotencyKey: uuid("idempotency_key").notNull(),
    sessionId: uuid("session_id"),
    turnId: uuid("turn_id"),
    sentiment: text("sentiment"),
    comment: losslessText("comment"),
    commentCodecVersion: losslessCodecVersion("comment_codec_version"),
    /** App and device facts the report was sent with (FeedbackContext). */
    context: jsonb("context").$type<Record<string, unknown>>(),
    /** Screenshot metadata in send order (FeedbackScreenshot); bytes are in object storage. */
    screenshots: jsonb("screenshots").$type<unknown[]>().notNull().default([]),
    /** What the server knew when the report arrived (FeedbackDiagnostics); never sent to clients. */
    diagnostics: jsonb("diagnostics").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspace: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    session: foreignKey({
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    turn: foreignKey({
      columns: [table.workspaceId, table.turnId],
      foreignColumns: [sessionTurns.workspaceId, sessionTurns.id],
    }).onDelete("cascade"),
    request: uniqueIndex("feedback_submissions_request_idx").on(
      table.workspaceId,
      table.subjectId,
      table.idempotencyKey,
    ),
    author: index("feedback_submissions_author_idx").on(
      table.workspaceId,
      table.subjectId,
      table.createdAt,
      table.id,
    ),
    sessionTime: index("feedback_submissions_session_idx").on(
      table.workspaceId,
      table.sessionId,
      table.createdAt,
      table.id,
    ),
  }),
);

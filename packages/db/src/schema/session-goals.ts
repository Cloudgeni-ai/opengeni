import type { SessionGoalChangeKind, SessionGoalMutationPolicy } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { managedAccounts } from "./accounts";
import { sessionTurnAttempts, sessionTurns } from "./session-turns";
import { sessions } from "./sessions";
import { workspaces } from "./workspaces";

export const sessionGoals = pgTable(
  "session_goals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("active"), // active | paused | completed
    text: text("text").notNull(),
    successCriteria: text("success_criteria"),
    rootConstraints: jsonb("root_constraints").$type<string[]>().notNull().default([]),
    evidence: text("evidence"), // set by goal_complete
    rationale: text("rationale"), // set by goal_pause
    pausedReason: text("paused_reason"), // agent | user_pause | api | no_progress | max_auto_continuations | limits | GoalAdmissionPausedReason | model_plan (open text)
    createdBy: text("created_by").notNull().default("api"), // api | agent | scheduled_task
    version: integer("version").notNull().default(1), // bumped on every set/update; progress signal
    // Semantic objective changes use a separate fence. `version` remains the
    // established lifecycle/wake identity for continuation compatibility.
    objectiveRevision: integer("objective_revision").notNull().default(1),
    mutationPolicy: text("mutation_policy")
      .$type<SessionGoalMutationPolicy>()
      .notNull()
      .default("preserve_intent"),
    autoContinuations: integer("auto_continuations").notNull().default(0),
    noProgressStreak: integer("no_progress_streak").notNull().default(0),
    maxAutoContinuations: integer("max_auto_continuations"), // per-goal override; a configured settings cap (if any) remains the hard ceiling
    lastContinuationTurnId: uuid("last_continuation_turn_id"),
    versionAtLastContinuation: integer("version_at_last_continuation"),
    // Postgres owns the continuation obligation. Terminal settlement advances
    // wakeRevision in the same transaction that makes the session idle;
    // materialization advances observedRevision only alongside the one typed
    // update, timeline events, usage row, and workflow-wake outbox row.
    // Temporal signals and workflow history are replaceable nudges over these
    // monotonic revisions.
    continuationWakeRevision: bigint("continuation_wake_revision", {
      mode: "number",
    })
      .notNull()
      .default(0),
    continuationObservedRevision: bigint("continuation_observed_revision", {
      mode: "number",
    })
      .notNull()
      .default(0),
    // A terminal condition can keep the goal active while making unchanged
    // autonomous input unsafe. The fence is honored only while this remains
    // the newest finished turn; newer work or a goal mutation clears it.
    continuationSuppressedTurnId: uuid("continuation_suppressed_turn_id"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceIdentity: uniqueIndex("session_goals_workspace_id_idx").on(
      table.workspaceId,
      table.id,
    ),
    workspaceSession: uniqueIndex("session_goals_workspace_session_idx").on(
      table.workspaceId,
      table.sessionId,
    ),
    status: index("session_goals_workspace_status_idx").on(table.workspaceId, table.status),
    // The session-work reconciler's inventory finds armed goal continuations
    // (a wake revision ahead of the observed one) through this.
    armedWork: index("session_goals_armed_work_idx")
      .on(table.workspaceId, table.sessionId)
      .where(
        sql`${table.status} = 'active' and ${table.continuationWakeRevision} > ${table.continuationObservedRevision}`,
      ),
    continuationRevisionValid: check(
      "session_goals_continuation_revision_check",
      sql`${table.continuationWakeRevision} >= 0 and ${table.continuationObservedRevision} >= 0 and ${table.continuationObservedRevision} <= ${table.continuationWakeRevision} and ${table.continuationWakeRevision} <= 9007199254740991 and ${table.continuationObservedRevision} <= 9007199254740991`,
    ),
  }),
);

/**
 * Immutable semantic goal history. A proposal is never model-visible until a
 * later applied row references it; rejection is another immutable decision
 * row rather than mutation of the original proposal.
 */
export const sessionGoalRevisions = pgTable(
  "session_goal_revisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    goalId: uuid("goal_id").notNull(),
    disposition: text("disposition").$type<"applied" | "proposed" | "rejected">().notNull(),
    changeKind: text("change_kind").$type<SessionGoalChangeKind>().notNull(),
    baseObjectiveRevision: integer("base_objective_revision").notNull(),
    resultObjectiveRevision: integer("result_objective_revision"),
    text: text("text").notNull(),
    successCriteria: text("success_criteria"),
    rootConstraints: jsonb("root_constraints").$type<string[]>().notNull().default([]),
    mutationPolicy: text("mutation_policy").$type<SessionGoalMutationPolicy>().notNull(),
    rationale: text("rationale").notNull(),
    actor: text("actor").$type<"agent" | "api" | "scheduled_task">().notNull(),
    actorTurnId: uuid("actor_turn_id"),
    actorAttemptId: uuid("actor_attempt_id"),
    proposalId: uuid("proposal_id"),
    rollbackOfRevisionId: uuid("rollback_of_revision_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "session_goal_revisions_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceSession: foreignKey({
      name: "session_goal_revisions_workspace_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
    actorTurn: foreignKey({
      name: "session_goal_revisions_actor_turn_fk",
      columns: [table.workspaceId, table.actorTurnId],
      foreignColumns: [sessionTurns.workspaceId, sessionTurns.id],
    }).onDelete("restrict"),
    actorAttempt: foreignKey({
      name: "session_goal_revisions_actor_attempt_fk",
      columns: [table.workspaceId, table.actorAttemptId],
      foreignColumns: [sessionTurnAttempts.workspaceId, sessionTurnAttempts.id],
    }).onDelete("restrict"),
    proposal: foreignKey({
      name: "session_goal_revisions_proposal_fk",
      columns: [table.workspaceId, table.proposalId],
      foreignColumns: [table.workspaceId, table.id],
    }).onDelete("restrict"),
    rollbackOfRevision: foreignKey({
      name: "session_goal_revisions_rollback_of_revision_fk",
      columns: [table.workspaceId, table.rollbackOfRevisionId],
      foreignColumns: [table.workspaceId, table.id],
    }).onDelete("restrict"),
    appliedRevision: uniqueIndex("session_goal_revisions_applied_revision_uq")
      .on(table.workspaceId, table.goalId, table.resultObjectiveRevision)
      .where(sql`${table.disposition} = 'applied'`),
    goalTimeline: index("session_goal_revisions_goal_timeline_idx").on(
      table.workspaceId,
      table.goalId,
      table.createdAt,
      table.id,
    ),
    proposalDecision: uniqueIndex("session_goal_revisions_proposal_decision_uq")
      .on(table.workspaceId, table.proposalId)
      .where(
        sql`${table.proposalId} is not null and ${table.disposition} in ('applied', 'rejected')`,
      ),
    rollbackRequest: uniqueIndex("session_goal_revisions_rollback_request_uq")
      .on(table.workspaceId, table.goalId, table.rollbackOfRevisionId, table.baseObjectiveRevision)
      .where(sql`${table.disposition} = 'applied' and ${table.rollbackOfRevisionId} is not null`),
    dispositionValid: check(
      "session_goal_revisions_disposition_chk",
      sql`${table.disposition} in ('applied', 'proposed', 'rejected')`,
    ),
    changeKindValid: check(
      "session_goal_revisions_change_kind_chk",
      sql`${table.changeKind} in ('refinement', 'adaptation', 'replacement')`,
    ),
    policyValid: check(
      "session_goal_revisions_policy_chk",
      sql`${table.mutationPolicy} in ('review_changes', 'preserve_intent', 'autonomous_adaptation')`,
    ),
    revisionShape: check(
      "session_goal_revisions_revision_shape_chk",
      sql`(${table.disposition} = 'applied' and ${table.resultObjectiveRevision} = ${table.baseObjectiveRevision} + 1)
        or (${table.disposition} in ('proposed', 'rejected') and ${table.resultObjectiveRevision} is null)`,
    ),
    lineageShape: check(
      "session_goal_revisions_lineage_shape_chk",
      sql`(${table.disposition} = 'proposed' and ${table.proposalId} is null and ${table.rollbackOfRevisionId} is null)
        or (${table.disposition} = 'rejected' and ${table.proposalId} is not null and ${table.rollbackOfRevisionId} is null)
        or (${table.disposition} = 'applied' and not (${table.proposalId} is not null and ${table.rollbackOfRevisionId} is not null))`,
    ),
  }),
);

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { workspaces } from "./workspaces";

const xid8 = customType<{ data: string; driverData: string }>({ dataType: () => "xid8" });

// Tasks for agents (2285, docs/design/agent-tasks.md). Nothing reads them yet.

/** The last task number of a workspace, and the lock its task writes take. */
export const agentTaskCounters = pgTable(
  "agent_task_counters",
  {
    workspaceId: uuid("workspace_id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    lastNumber: integer("last_number").notNull().default(0),
    /** The last transaction that wrote tasks (2288). */
    changedXid: xid8("changed_xid"),
  },
  (table) => ({
    workspace: foreignKey({
      name: "agent_task_counters_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  }),
);

/** How far the last search for task news had seen, and when the next may start (2288). */
export const agentTaskSearches = pgTable(
  "agent_task_searches",
  {
    workspaceId: uuid("workspace_id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    /** Every transaction before this one had ended when the last search began. */
    seenXid: xid8("seen_xid").notNull().default("0"),
    searchedAt: timestamp("searched_at", { withTimezone: true }),
    restUntil: timestamp("rest_until", { withTimezone: true })
      .notNull()
      .default(sql`'-infinity'`),
  },
  (table) => ({
    workspace: foreignKey({
      name: "agent_task_searches_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  }),
);

/** The tasks one call created under one task. One chat hears of all of them. */
export const agentTaskGroups = pgTable(
  "agent_task_groups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    /** Null for tasks that are part of no other. */
    underTaskId: uuid("under_task_id"),
    /** The chat that made the call, and the person its turn ran for. */
    askedBySessionId: uuid("asked_by_session_id"),
    askedBySubjectId: text("asked_by_subject_id"),
    /** False for tasks a person made without a chat. Stays when the chat is deleted. */
    askedByChat: boolean("asked_by_chat").notNull(),
    /** Who hears of the group now: the owner of the task it is under, or who asked. */
    askerSessionId: uuid("asker_session_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    scope: unique("agent_task_groups_workspace_id_key").on(table.workspaceId, table.id),
    workspace: foreignKey({
      name: "agent_task_groups_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    under: index("agent_task_groups_under_idx").on(table.workspaceId, table.underTaskId),
    asker: index("agent_task_groups_asker_idx").on(table.workspaceId, table.askerSessionId),
    askedBy: index("agent_task_groups_asked_by_idx").on(table.workspaceId, table.askedBySessionId),
  }),
);

/** Work one chat asks for and one chat must finish. */
export const agentTasks = pgTable(
  "agent_tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    number: integer("number").notNull(),
    groupId: uuid("group_id").notNull(),
    /** The asking chat's own name for it: the same key from it is the same task. */
    key: text("key"),
    keySessionId: uuid("key_session_id"),
    title: text("title").notNull(),
    body: text("body").notNull(),
    textRevision: integer("text_revision").notNull().default(1),
    state: text("state").$type<"open" | "done" | "dropped">().notNull().default("open"),
    /** Rises each time the task is settled or opened again. */
    settledRevision: integer("settled_revision").notNull().default(0),
    ownerSessionId: uuid("owner_session_id"),
    /** Rises with every handover. */
    ownerEpoch: integer("owner_epoch").notNull().default(1),
    /** Open tasks it needs, and open tasks under it. */
    openNeeds: integer("open_needs").notNull().default(0),
    openUnder: integer("open_under").notNull().default(0),
    /** Rises each time the last task it needs is settled. */
    needsRevision: integer("needs_revision").notNull().default(0),
    /** Rises each time the last task it waits for is settled, needed or under it. */
    readyRevision: integer("ready_revision").notNull().default(0),
    /** `session_create` started its owner with it, so the owner's final answer settles it. */
    settledByAnswer: boolean("settled_by_answer").notNull().default(false),
    ownerWroteAt: timestamp("owner_wrote_at", { withTimezone: true }),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    scope: unique("agent_tasks_workspace_id_key").on(table.workspaceId, table.id),
    number: unique("agent_tasks_number_key").on(table.workspaceId, table.number),
    workspace: foreignKey({
      name: "agent_tasks_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    group: foreignKey({
      name: "agent_tasks_group_fk",
      columns: [table.workspaceId, table.groupId],
      foreignColumns: [agentTaskGroups.workspaceId, agentTaskGroups.id],
    }).onDelete("cascade"),
    key: uniqueIndex("agent_tasks_key_idx")
      .on(table.workspaceId, table.keySessionId, table.key)
      .where(sql`${table.keySessionId} is not null`),
    byGroup: index("agent_tasks_group_idx").on(table.workspaceId, table.groupId, table.number),
    byOwner: index("agent_tasks_owner_idx").on(
      table.workspaceId,
      table.ownerSessionId,
      table.groupId,
    ),
    ready: index("agent_tasks_ready_idx")
      .on(table.workspaceId, table.ownerSessionId, table.groupId)
      .where(sql`${table.state} = 'open' and ${table.openNeeds} = 0 and ${table.openUnder} = 0`),
  }),
);

/** Which tasks must be settled before another starts. */
export const agentTaskNeeds = pgTable(
  "agent_task_needs",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    taskId: uuid("task_id").notNull(),
    needsTaskId: uuid("needs_task_id").notNull(),
  },
  (table) => ({
    identity: primaryKey({
      name: "agent_task_needs_pkey",
      columns: [table.taskId, table.needsTaskId],
    }),
    workspace: foreignKey({
      name: "agent_task_needs_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    task: foreignKey({
      name: "agent_task_needs_task_fk",
      columns: [table.workspaceId, table.taskId],
      foreignColumns: [agentTasks.workspaceId, agentTasks.id],
    }).onDelete("cascade"),
    needed: foreignKey({
      name: "agent_task_needs_needed_fk",
      columns: [table.workspaceId, table.needsTaskId],
      foreignColumns: [agentTasks.workspaceId, agentTasks.id],
    }).onDelete("cascade"),
    byNeeded: index("agent_task_needs_needed_idx").on(
      table.workspaceId,
      table.needsTaskId,
      table.taskId,
    ),
  }),
);

export type AgentTaskLogKind =
  | "created"
  | "given"
  | "returned"
  | "changed"
  | "moved"
  | "note"
  | "done"
  | "dropped"
  | "reopened";

/** What happened to a task, with its notes and results. Only added to. */
export const agentTaskLog = pgTable(
  "agent_task_log",
  {
    id: bigint("id", { mode: "number" }).generatedAlwaysAsIdentity().primaryKey(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    taskId: uuid("task_id").notNull(),
    kind: text("kind").$type<AgentTaskLogKind>().notNull(),
    /** No foreign keys: the line stays when the chat is deleted. */
    sessionId: uuid("session_id"),
    turnId: uuid("turn_id"),
    subjectId: text("subject_id"),
    /** What a queued message freezes, for the turn that delivers this. */
    authority: jsonb("authority").$type<Record<string, unknown>>(),
    fromSessionId: uuid("from_session_id"),
    toSessionId: uuid("to_session_id"),
    say: text("say"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspace: foreignKey({
      name: "agent_task_log_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    task: foreignKey({
      name: "agent_task_log_task_fk",
      columns: [table.workspaceId, table.taskId],
      foreignColumns: [agentTasks.workspaceId, agentTasks.id],
    }).onDelete("cascade"),
    byTask: index("agent_task_log_task_idx").on(table.workspaceId, table.taskId, table.id),
  }),
);

/** What a chat was told about a task, or read of it, and in which turn. */
export const agentTaskTold = pgTable(
  "agent_task_told",
  {
    id: bigint("id", { mode: "number" }).generatedAlwaysAsIdentity().primaryKey(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    taskId: uuid("task_id").notNull(),
    /** No foreign key: what a deleted chat had heard is not shown again. */
    sessionId: uuid("session_id").notNull(),
    turnId: uuid("turn_id").notNull(),
    kind: text("kind")
      .$type<"assignment" | "result" | "standstill" | "read" | "note" | "lost">()
      .notNull(),
    /** Which assignment, result or standstill, the text it read, the last note, or how it lost the task. */
    name: text("name").notNull(),
    /** The task above whose owner was told, with its owner epoch then. */
    placeTaskId: uuid("place_task_id"),
    placeEpoch: integer("place_epoch"),
    /** The group it was told for. Null for what the chat did itself. */
    groupId: uuid("group_id"),
    problem: boolean("problem").notNull().default(false),
    toldAt: timestamp("told_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspace: foreignKey({
      name: "agent_task_told_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    task: foreignKey({
      name: "agent_task_told_task_fk",
      columns: [table.workspaceId, table.taskId],
      foreignColumns: [agentTasks.workspaceId, agentTasks.id],
    }).onDelete("cascade"),
    byTask: index("agent_task_told_task_idx").on(table.workspaceId, table.taskId, table.sessionId),
    bySession: index("agent_task_told_session_idx").on(
      table.workspaceId,
      table.sessionId,
      table.groupId,
    ),
  }),
);

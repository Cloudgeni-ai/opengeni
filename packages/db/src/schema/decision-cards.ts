import type {
  DecisionCardAnswerKind,
  DecisionCardAssumed,
  DecisionCardDraftVersion,
  DecisionCardKind,
  DecisionCardPriority,
  DecisionCardPriorityReason,
  DecisionCardRequestKind,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { managedAccounts } from "./accounts";
import { sessions } from "./sessions";
import { workspaces } from "./workspaces";

/** What an agent needs a person for, posted in its chat (2143, docs/decision-cards.md). */
export const decisionCards = pgTable(
  "decision_cards",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    cardKey: text("card_key").notNull(),
    kind: text("kind").$type<DecisionCardKind>().notNull(),
    state: text("state")
      .$type<"waiting" | "answered" | "withdrawn" | "assumed">()
      .notNull()
      .default("waiting"),
    revision: integer("revision").notNull().default(1),
    title: text("title").notNull(),
    content: jsonb("content").$type<Record<string, unknown>>().notNull(),
    decideBy: timestamp("decide_by", { withTimezone: true }),
    /** What the agent gave it (2231). */
    priority: smallint("priority").$type<DecisionCardPriority>().notNull().default(2),
    /** By person: why another chat's agent changed it in their stack. */
    priorityReasons: jsonb("priority_reasons")
      .$type<Record<string, DecisionCardPriorityReason>>()
      .notNull()
      .default({}),
    answerId: uuid("answer_id"),
    eventSequence: integer("event_sequence"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    /** When its agent goes on with the card's own assumption if nobody has answered (2233). */
    assumeAt: timestamp("assume_at", { withTimezone: true }),
    /** The turn that posted this revision. */
    postedTurnId: uuid("posted_turn_id"),
    /** What the agent went on with without an answer; kept when the person changes it. */
    assumed: jsonb("assumed").$type<DecisionCardAssumed>(),
    /** Why the agent took the card back. */
    withdrawnBecause: text("withdrawn_because"),
  },
  (table) => ({
    assume: index("decision_cards_assume_idx")
      .on(table.assumeAt)
      .where(sql`${table.state} = 'waiting' and ${table.assumeAt} is not null`),
    waiting: index("decision_cards_waiting_idx")
      .on(table.workspaceId)
      .where(sql`${table.state} = 'waiting' and ${table.kind} = 'decision'`),
    key: unique("decision_cards_key_unique").on(table.workspaceId, table.sessionId, table.cardKey),
    scope: unique("decision_cards_scope_unique").on(table.workspaceId, table.id),
    workspace: foreignKey({
      name: "decision_cards_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    session: foreignKey({
      name: "decision_cards_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
  }),
);

/** Every answer a card got, kept when the card comes back. */
export const decisionCardAnswers = pgTable(
  "decision_card_answers",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    cardId: uuid("card_id").notNull(),
    cardRevision: integer("card_revision").notNull(),
    subjectId: text("subject_id").notNull(),
    agentSessionId: uuid("agent_session_id"),
    answer: text("answer").$type<DecisionCardAnswerKind>().notNull(),
    choiceId: text("choice_id"),
    said: text("said").notNull(),
    /** Their own version of the card's draft, when they changed it (2309). */
    draft: jsonb("draft").$type<DecisionCardDraftVersion>(),
    turnId: uuid("turn_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** When the person took back an answer an agent gave for them (2238). */
    takenBackAt: timestamp("taken_back_at", { withTimezone: true }),
    /** The turn that last told the chat so, kept when it was removed and the answer counts again. */
    takenBackTurnId: uuid("taken_back_turn_id"),
  },
  (table) => ({
    card: foreignKey({
      name: "decision_card_answers_card_fk",
      columns: [table.workspaceId, table.cardId],
      foreignColumns: [decisionCards.workspaceId, decisionCards.id],
    }).onDelete("cascade"),
    byCard: index("decision_card_answers_card_idx").on(
      table.workspaceId,
      table.cardId,
      table.createdAt,
    ),
    byTurn: index("decision_card_answers_turn_idx")
      .on(table.workspaceId, table.turnId)
      .where(sql`${table.turnId} is not null`),
    byTakenBackTurn: index("decision_card_answers_taken_back_turn_idx")
      .on(table.workspaceId, table.takenBackTurnId)
      .where(sql`${table.takenBackTurnId} is not null`),
  }),
);

/** Where a card stands in each decider's stack: ids, times and its priority, never its text. */
export const decisionCardPlaces = pgTable(
  "decision_card_places",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    cardId: uuid("card_id").notNull(),
    subjectId: text("subject_id").notNull(),
    kind: text("kind").$type<DecisionCardKind>().notNull(),
    open: boolean("open").notNull().default(true),
    /** Theirs when `priorityByPerson`, otherwise an agent's (2231). */
    priority: smallint("priority").$type<DecisionCardPriority>().notNull().default(2),
    priorityByPerson: boolean("priority_by_person").notNull().default(false),
    /** The card's own deadline and age, which order cards of one priority. */
    decideBy: timestamp("decide_by", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** No longer read (2231); the previous release still writes it. */
    place: bigint("place", { mode: "number" }).notNull().default(0),
    awayUntil: timestamp("away_until", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    identity: primaryKey({
      name: "decision_card_places_pkey",
      columns: [table.workspaceId, table.cardId, table.subjectId],
    }),
    card: foreignKey({
      name: "decision_card_places_card_fk",
      columns: [table.workspaceId, table.cardId],
      foreignColumns: [decisionCards.workspaceId, decisionCards.id],
    }).onDelete("cascade"),
    stack: index("decision_card_places_stack_idx")
      .on(table.accountId, table.subjectId, table.place)
      .where(sql`${table.open}`),
  }),
);

/** One row per phone alert; `sync_decision_card_pushes_v1` makes the phones' queue match them. */
export const decisionCardAlerts = pgTable(
  "decision_card_alerts",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    cardId: uuid("card_id").notNull(),
    subjectId: text("subject_id").notNull(),
    alertKey: text("alert_key").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    eventSequence: integer("event_sequence"),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    identity: primaryKey({
      name: "decision_card_alerts_pkey",
      columns: [table.workspaceId, table.cardId, table.subjectId, table.alertKey],
    }),
    card: foreignKey({
      name: "decision_card_alerts_card_fk",
      columns: [table.workspaceId, table.cardId],
      foreignColumns: [decisionCards.workspaceId, decisionCards.id],
    }).onDelete("cascade"),
  }),
);

/** The priority of a request in the stack, where someone chose one (2234). */
export const decisionRequestPriorities = pgTable(
  "decision_request_priorities",
  {
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    requestKind: text("request_kind").$type<DecisionCardRequestKind>().notNull(),
    /** The question's or approval's own id, a connection card's key, `goal`, or a Skill's version. */
    sourceKey: text("source_key").notNull(),
    /** Empty for the number its own agent gave it. */
    subjectId: text("subject_id").notNull(),
    priority: smallint("priority").$type<DecisionCardPriority>().notNull(),
    /** The person chose it themselves, so agents no longer change it. */
    byPerson: boolean("by_person").notNull().default(false),
    /** Why an agent chose it, and the chat it did so from. */
    because: text("because"),
    agentSessionId: uuid("agent_session_id"),
    /** When the person wants a Skill change back; the others keep that on their inbox item (2273). */
    awayUntil: timestamp("away_until", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    identity: primaryKey({
      name: "decision_request_priorities_pkey",
      columns: [
        table.workspaceId,
        table.sessionId,
        table.requestKind,
        table.sourceKey,
        table.subjectId,
      ],
    }),
    workspace: foreignKey({
      name: "decision_request_priorities_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    session: foreignKey({
      name: "decision_request_priorities_session_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("cascade"),
  }),
);

/** A person's own decision-card settings in one account. The keeper no longer does anything (2231). */
export const decisionCardSettings = pgTable(
  "decision_card_settings",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    subjectId: text("subject_id").notNull(),
    keeperWorkspaceId: uuid("keeper_workspace_id"),
    keeperSessionId: uuid("keeper_session_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    identity: primaryKey({
      name: "decision_card_settings_pkey",
      columns: [table.accountId, table.subjectId],
    }),
  }),
);

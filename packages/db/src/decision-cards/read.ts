import type { DecisionCardAnswerKind, DecisionCardKind, SessionAvatar } from "@opengeni/contracts";
import { DECISION_CARD_SETTLED_HOURS } from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import {
  type Database,
  rawRows,
  withRlsContext,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
} from "../database";
import { decisionCardPlaces, decisionCardSettings, sessions, workspaces } from "../schema";
import { anyOf } from "../sql-arrays";
import { TURN_ADDITION_TARGET_METADATA_KEY } from "../turn-additions";
import type { StackScope } from "./order";

export type DecisionCardAnswerRow = {
  id: string;
  revision: number;
  subjectId: string;
  agentSessionId: string | null;
  answer: DecisionCardAnswerKind;
  choiceId: string | null;
  said: string;
  createdAt: string;
};

/** A card without anyone's place in it. */
export type DecisionCardRow = {
  id: string;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  sessionTitle: string | null;
  sessionAvatar: SessionAvatar | null;
  agentId: string | null;
  /** Whether only its owner can see the card's chat. */
  sessionPrivate: boolean;
  key: string;
  kind: DecisionCardKind;
  title: string;
  content: Record<string, unknown>;
  decideBy: string | null;
  revision: number;
  /** `answered` splits by what became of the turn that carries the answer. */
  state: "waiting" | "with_agent" | "done" | "withdrawn";
  failed: boolean;
  deciders: string[];
  answers: DecisionCardAnswerRow[];
  eventSequence: number | null;
  createdAt: string;
  updatedAt: string;
};

/** A card as it stands in one person's stack. */
export type PlacedDecisionCardRow = DecisionCardRow & { awayUntil: string | null };

type CardRecord = {
  id: string;
  account_id: string;
  workspace_id: string;
  session_id: string;
  session_title: string | null;
  session_avatar: SessionAvatar | null;
  agent_id: string | null;
  session_private: boolean;
  card_key: string;
  kind: DecisionCardKind;
  title: string;
  content: Record<string, unknown>;
  decide_by: string | null;
  revision: number;
  state: "waiting" | "answered" | "withdrawn";
  turn_status: string | null;
  deciders: string[];
  answers: DecisionCardAnswerRow[];
  event_sequence: number | null;
  created_at: string;
  updated_at: string;
};

const iso = (value: string | Date): string => new Date(value).toISOString();

const WORKING = new Set(["queued", "running", "requires_action", "recovering", "waiting_capacity"]);
const STOPPED = new Set(["failed", "cancelled"]);

function mapCard(row: CardRecord): DecisionCardRow {
  const status = row.turn_status;
  return {
    id: row.id,
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    sessionTitle: row.session_title,
    sessionAvatar: row.session_avatar,
    agentId: row.agent_id,
    sessionPrivate: row.session_private,
    key: row.card_key,
    kind: row.kind,
    title: row.title,
    content: row.content,
    decideBy: row.decide_by === null ? null : iso(row.decide_by),
    revision: row.revision,
    state:
      row.state !== "answered"
        ? row.state
        : status !== null && WORKING.has(status)
          ? "with_agent"
          : "done",
    failed: row.state === "answered" && status !== null && STOPPED.has(status),
    deciders: row.deciders,
    answers: row.answers.map((answer) => ({ ...answer, createdAt: iso(answer.createdAt) })),
    eventSequence: row.event_sequence,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

/**
 * Cards whose chat the current row-security context can see. The state of an
 * answered card follows the turn that read the answer: the message's own, or
 * the running turn it was added to.
 */
async function readCards(
  tx: Database,
  workspaceId: string,
  which: { ids: readonly string[] } | { sessionId: string },
): Promise<DecisionCardRow[]> {
  const rows = await rawRows<CardRecord>(
    tx,
    sql`select card.id, card.account_id, card.workspace_id, card.session_id,
        session.title as session_title, session.avatar as session_avatar, session.agent_id,
        session.visibility = 'user_private' as session_private,
        card.card_key, card.kind, card.title, card.content, card.decide_by, card.revision,
        card.state, card.event_sequence, card.created_at, card.updated_at,
        coalesce(joined.status, turn.status) as turn_status,
        (select coalesce(jsonb_agg(place.subject_id order by place.subject_id), '[]'::jsonb)
          from decision_card_places place
          where place.workspace_id = card.workspace_id and place.card_id = card.id) as deciders,
        (select coalesce(jsonb_agg(jsonb_build_object(
            'id', given.id, 'revision', given.card_revision, 'subjectId', given.subject_id,
            'agentSessionId', given.agent_session_id, 'answer', given.answer,
            'choiceId', given.choice_id, 'said', given.said, 'createdAt', given.created_at)
            order by given.created_at, given.id), '[]'::jsonb)
          from decision_card_answers given
          where given.workspace_id = card.workspace_id and given.card_id = card.id) as answers
      from decision_cards card
      join sessions session
        on session.workspace_id = card.workspace_id and session.id = card.session_id
      left join decision_card_answers answer
        on answer.workspace_id = card.workspace_id and answer.id = card.answer_id
      left join session_turns turn
        on turn.workspace_id = card.workspace_id and turn.id = answer.turn_id
      left join session_turns joined
        on turn.status = 'superseded' and joined.workspace_id = card.workspace_id
          and joined.id = nullif(turn.metadata ->> ${TURN_ADDITION_TARGET_METADATA_KEY}, '')::uuid
      where card.workspace_id = ${workspaceId}::uuid
        and session.archived_at is null and session.content_archive_state is null
        and ${
          "ids" in which
            ? anyOf(sql`card.id`, which.ids, "uuid")
            : sql`card.session_id = ${which.sessionId}::uuid`
        }`,
  );
  return rows.map(mapCard);
}

/** One card as this person sees it; null when it, or its chat, is not visible to them. */
export async function getDecisionCard(
  db: Database,
  input: { workspaceId: string; cardId: string; subjectId: string },
): Promise<PlacedDecisionCardRow | null> {
  return await withWorkspaceSubjectRls(db, input.workspaceId, input.subjectId, async (tx) => {
    const [card] = await readCards(tx, input.workspaceId, { ids: [input.cardId] });
    if (!card) return null;
    const [place] = await tx
      .select({ awayUntil: decisionCardPlaces.awayUntil })
      .from(decisionCardPlaces)
      .where(
        and(
          eq(decisionCardPlaces.workspaceId, input.workspaceId),
          eq(decisionCardPlaces.cardId, input.cardId),
          eq(decisionCardPlaces.subjectId, input.subjectId),
        ),
      );
    return { ...card, awayUntil: place?.awayUntil?.toISOString() ?? null };
  });
}

/** Which of these people can see a chat, and whether only its owner can. */
export async function decisionCardChatAudience(
  db: Database,
  input: { workspaceId: string; sessionId: string; subjectIds: readonly string[] },
): Promise<{ private: boolean; canSee: Set<string> }> {
  const canSee = new Set<string>();
  let isPrivate = false;
  for (const subjectId of new Set(input.subjectIds)) {
    const [chat] = await withWorkspaceSubjectRls(db, input.workspaceId, subjectId, (tx) =>
      tx
        .select({ visibility: sessions.visibility })
        .from(sessions)
        .where(and(eq(sessions.workspaceId, input.workspaceId), eq(sessions.id, input.sessionId))),
    );
    if (!chat) continue;
    canSee.add(subjectId);
    isPrivate = chat.visibility === "user_private";
  }
  return { private: isPrivate, canSee };
}

/** Every card a chat posted, newest first. */
export async function listSessionDecisionCards(
  db: Database,
  input: { workspaceId: string; sessionId: string },
): Promise<DecisionCardRow[]> {
  const cards = await withWorkspaceRls(db, input.workspaceId, (tx) =>
    readCards(tx, input.workspaceId, { sessionId: input.sessionId }),
  );
  return cards.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export type DecisionCardPlaceRow = {
  cardId: string;
  workspaceId: string;
  kind: DecisionCardKind;
  open: boolean;
  awayUntil: string | null;
};

/** The person's places in stack order: decisions, then FYIs, then what was settled lately. */
export async function listDecisionCardPlaces(
  db: Database,
  scope: StackScope,
): Promise<DecisionCardPlaceRow[]> {
  return await withRlsContext(db, { accountId: scope.accountId }, async (tx) => {
    const rows = await tx
      .select()
      .from(decisionCardPlaces)
      .where(
        and(
          eq(decisionCardPlaces.accountId, scope.accountId),
          eq(decisionCardPlaces.subjectId, scope.subjectId),
          sql`(${decisionCardPlaces.open} or ${decisionCardPlaces.updatedAt}
            > now() - make_interval(hours => ${DECISION_CARD_SETTLED_HOURS}))`,
        ),
      )
      .orderBy(
        sql`${decisionCardPlaces.open} desc`,
        // "decision" sorts before "fyi".
        sql`${decisionCardPlaces.kind} asc`,
        sql`case when ${decisionCardPlaces.open} then ${decisionCardPlaces.place} end asc`,
        sql`${decisionCardPlaces.updatedAt} desc`,
        sql`${decisionCardPlaces.cardId} asc`,
      );
    return rows.map((row) => ({
      cardId: row.cardId,
      workspaceId: row.workspaceId,
      kind: row.kind,
      open: row.open,
      awayUntil: row.awayUntil?.toISOString() ?? null,
    }));
  });
}

/**
 * The cards at these places the person can see, in the same order. Reads each
 * workspace as the person, so a chat they lost access to drops out.
 */
export async function readPlacedDecisionCards(
  db: Database,
  subjectId: string,
  places: readonly DecisionCardPlaceRow[],
): Promise<PlacedDecisionCardRow[]> {
  const byWorkspace = new Map<string, string[]>();
  for (const place of places) {
    byWorkspace.set(place.workspaceId, [
      ...(byWorkspace.get(place.workspaceId) ?? []),
      place.cardId,
    ]);
  }
  const cards = new Map<string, DecisionCardRow>();
  for (const [workspaceId, ids] of byWorkspace) {
    const found = await withWorkspaceSubjectRls(db, workspaceId, subjectId, (tx) =>
      readCards(tx, workspaceId, { ids }),
    );
    for (const card of found) cards.set(card.id, card);
  }
  return places.flatMap((place) => {
    const card = cards.get(place.cardId);
    return card ? [{ ...card, awayUntil: place.awayUntil }] : [];
  });
}

/** The account's workspaces that have decision cards turned on. */
export async function listWorkspacesWithDecisionCards(
  db: Database,
  accountId: string,
): Promise<string[]> {
  return await withRlsContext(db, { accountId, workspaceId: null }, async (tx) => {
    const rows = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.accountId, accountId),
          sql`${workspaces.settings} -> 'decisionCardsEnabled' = 'true'::jsonb`,
        ),
      );
    return rows.map((row) => row.id);
  });
}

export type DecisionCardKeeper = { workspaceId: string; sessionId: string };

/** The chat whose agent keeps the person's whole stack; null when nobody does. */
export async function getDecisionCardKeeper(
  db: Database,
  scope: StackScope,
): Promise<DecisionCardKeeper | null> {
  return await withRlsContext(db, { accountId: scope.accountId }, async (tx) => {
    const [row] = await tx
      .select()
      .from(decisionCardSettings)
      .where(
        and(
          eq(decisionCardSettings.accountId, scope.accountId),
          eq(decisionCardSettings.subjectId, scope.subjectId),
        ),
      )
      .limit(1);
    return row?.keeperWorkspaceId && row.keeperSessionId
      ? { workspaceId: row.keeperWorkspaceId, sessionId: row.keeperSessionId }
      : null;
  });
}

export async function setDecisionCardKeeper(
  db: Database,
  scope: StackScope,
  keeper: DecisionCardKeeper | null,
): Promise<void> {
  const values = {
    keeperWorkspaceId: keeper?.workspaceId ?? null,
    keeperSessionId: keeper?.sessionId ?? null,
    updatedAt: new Date(),
  };
  await withRlsContext(db, { accountId: scope.accountId }, async (tx) => {
    await tx
      .insert(decisionCardSettings)
      .values({ ...scope, ...values })
      .onConflictDoUpdate({
        target: [decisionCardSettings.accountId, decisionCardSettings.subjectId],
        set: values,
      });
  });
}

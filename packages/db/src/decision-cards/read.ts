import type {
  DecisionCardAnswerKind,
  DecisionCardAssumed,
  DecisionCardDraftVersion,
  DecisionCardKind,
  DecisionCardPriority,
  DecisionCardPriorityReason,
  SessionAvatar,
} from "@opengeni/contracts";
import { DECISION_CARD_SETTLED_HOURS } from "@opengeni/contracts";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  type Database,
  rawRows,
  withRlsContext,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
} from "../database";
import {
  decisionCardAlerts,
  decisionCardPlaces,
  decisionCards,
  decisionCardSettings,
  sessions,
  workspaces,
} from "../schema";
import { anyOf } from "../sql-arrays";
import { TURN_ADDITION_TARGET_METADATA_KEY } from "../turn-additions";
import { namedSubjectLeftWorkspace } from "../workspaces/authority";
import { type StackScope, stackOrder } from "./order";

export type DecisionCardAnswerRow = {
  id: string;
  revision: number;
  subjectId: string;
  agentSessionId: string | null;
  answer: DecisionCardAnswerKind;
  choiceId: string | null;
  said: string;
  /** Their own version of the card's draft, when they changed it. */
  draft: DecisionCardDraftVersion | null;
  createdAt: string;
  /** When the person took back an answer an agent gave for them. */
  takenBackAt: string | null;
  /** The turn that last told the chat so, also when it was removed and the answer counts again. */
  takenBackTurnId: string | null;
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
  /** What the agent gave it. */
  priority: DecisionCardPriority;
  /** By person: why another chat's agent changed it in their stack. */
  priorityReasons: Record<string, DecisionCardPriorityReason>;
  revision: number;
  /** `answered` splits by what became of the turn that carries the answer. */
  state: "waiting" | "with_agent" | "done" | "withdrawn" | "assumed";
  /** What its agent went on with without an answer; kept when one came afterwards. */
  assumed: DecisionCardAssumed | null;
  withdrawnBecause: string | null;
  failed: boolean;
  deciders: string[];
  /** Oldest first; only the newest ones when the reader asked for fewer. */
  answers: DecisionCardAnswerRow[];
  /** How many answers the card has got. */
  answersTotal: number;
  eventSequence: number | null;
  createdAt: string;
  updatedAt: string;
};

/** A card as it stands in one person's stack. */
export type PlacedDecisionCardRow = DecisionCardRow & {
  awayUntil: string | null;
  /** Whether `priority` is the person's own choice. */
  priorityByPerson: boolean;
  /** Why another chat's agent changed the priority in this person's stack. */
  priorityReason: DecisionCardPriorityReason | null;
};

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
  priority: DecisionCardPriority;
  priority_reasons: Record<string, DecisionCardPriorityReason>;
  revision: number;
  state: "waiting" | "answered" | "withdrawn" | "assumed";
  assumed: DecisionCardAssumed | null;
  withdrawn_because: string | null;
  turn_status: string | null;
  deciders: string[];
  answers: DecisionCardAnswerRow[];
  answers_total: number;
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
    priority: row.priority,
    priorityReasons: row.priority_reasons,
    revision: row.revision,
    state:
      row.state !== "answered"
        ? row.state
        : status !== null && WORKING.has(status)
          ? "with_agent"
          : "done",
    assumed: row.assumed,
    withdrawnBecause: row.withdrawn_because,
    failed: row.state === "answered" && status !== null && STOPPED.has(status),
    deciders: row.deciders,
    answers: row.answers.map((answer) => ({
      ...answer,
      createdAt: iso(answer.createdAt),
      takenBackAt: answer.takenBackAt === null ? null : iso(answer.takenBackAt),
    })),
    answersTotal: row.answers_total,
    eventSequence: row.event_sequence,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

type WhichCards =
  | { ids: readonly string[] }
  | { sessionId: string; key: string }
  /** The chat's newest cards, those that wait first. */
  | { sessionId: string; newest: number };

/**
 * Cards whose chat the current row-security context can see, each with its
 * newest `answers`, or all of them. The state of an answered card follows the
 * turn that read the answer: the message's own, or the running turn it was
 * added to. That turn's id stands in JSON, and row security keeps a cast like
 * this one out of an index, which would read all the workspace's turns for each
 * card. So each turn is looked up by an id that is read first.
 */
async function readCards(
  tx: Database,
  workspaceId: string,
  which: WhichCards,
  answers: number | null = null,
): Promise<DecisionCardRow[]> {
  const rows = await rawRows<CardRecord>(
    tx,
    sql`select card.id, card.account_id, card.workspace_id, card.session_id,
        session.title as session_title, session.avatar as session_avatar, session.agent_id,
        session.visibility = 'user_private' as session_private,
        card.card_key, card.kind, card.title, card.content, card.decide_by, card.priority,
        card.priority_reasons,
        card.revision, card.state, card.assumed, card.withdrawn_because, card.event_sequence, card.created_at, card.updated_at,
        coalesce(joined.status, turn.status) as turn_status,
        (select coalesce(jsonb_agg(place.subject_id order by place.subject_id), '[]'::jsonb)
          from decision_card_places place
          where place.workspace_id = card.workspace_id and place.card_id = card.id) as deciders,
        (select coalesce(jsonb_agg(jsonb_build_object(
            'id', given.id, 'revision', given.card_revision, 'subjectId', given.subject_id,
            'agentSessionId', given.agent_session_id, 'answer', given.answer,
            'choiceId', given.choice_id, 'said', given.said, 'draft', given.draft, 'createdAt', given.created_at,
            'takenBackAt', given.taken_back_at,
            'takenBackTurnId', given.taken_back_turn_id)
            order by given.created_at, given.id), '[]'::jsonb)
          from (select * from decision_card_answers each
            where each.workspace_id = card.workspace_id and each.card_id = card.id
            order by each.created_at desc, each.id desc limit ${answers}::integer) given) as answers,
        (select count(*)::integer from decision_card_answers each
          where each.workspace_id = card.workspace_id and each.card_id = card.id) as answers_total
      from decision_cards card
      join sessions session
        on session.workspace_id = card.workspace_id and session.id = card.session_id
      left join decision_card_answers answer
        on answer.workspace_id = card.workspace_id and answer.id = card.answer_id
      left join lateral (
        select own.status, case when own.status = 'superseded'
            then nullif(own.metadata ->> ${TURN_ADDITION_TARGET_METADATA_KEY}, '')::uuid end as added_to
          from session_turns own
          where own.workspace_id = card.workspace_id and own.id = answer.turn_id
          limit 1) turn on true
      left join lateral (
        select target.status from session_turns target
          where target.workspace_id = card.workspace_id and target.id = turn.added_to
          limit 1) joined on true
      where card.workspace_id = ${workspaceId}::uuid
        and session.archived_at is null and session.content_archive_state is null
        and ${
          "ids" in which
            ? anyOf(sql`card.id`, which.ids, "uuid")
            : sql`card.session_id = ${which.sessionId}::uuid`
        }
        ${"key" in which ? sql`and card.card_key = ${which.key}` : sql``}
      ${
        "newest" in which
          ? sql`order by card.state = 'waiting' desc, card.updated_at desc, card.id
              limit ${which.newest}::integer`
          : sql``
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
      .select({
        awayUntil: decisionCardPlaces.awayUntil,
        priority: decisionCardPlaces.priority,
        priorityByPerson: decisionCardPlaces.priorityByPerson,
      })
      .from(decisionCardPlaces)
      .where(
        and(
          eq(decisionCardPlaces.workspaceId, input.workspaceId),
          eq(decisionCardPlaces.cardId, input.cardId),
          eq(decisionCardPlaces.subjectId, input.subjectId),
        ),
      );
    return {
      ...card,
      awayUntil: place?.awayUntil?.toISOString() ?? null,
      priority: place?.priority ?? card.priority,
      priorityByPerson: place?.priorityByPerson ?? false,
      priorityReason: card.priorityReasons[input.subjectId] ?? null,
    };
  });
}

/**
 * Which of these people can see a chat, and whether only its owner can. Someone
 * who left the workspace can't.
 */
export async function decisionCardChatAudience(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    subjectIds: readonly string[];
  },
): Promise<{ private: boolean; canSee: Set<string> }> {
  const canSee = new Set<string>();
  let isPrivate = false;
  for (const subjectId of new Set(input.subjectIds)) {
    if (await namedSubjectLeftWorkspace(db, { ...input, subjectId })) continue;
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

/** Which of these chats everyone in the workspace can open. */
export async function listSharedChats(
  db: Database,
  workspaceId: string,
  sessionIds: readonly string[],
): Promise<Set<string>> {
  if (sessionIds.length === 0) return new Set();
  const chats = await withWorkspaceRls(db, workspaceId, (tx) =>
    tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.workspaceId, workspaceId),
          anyOf(sessions.id, sessionIds),
          eq(sessions.visibility, "workspace_shared"),
        ),
      ),
  );
  return new Set(chats.map((chat) => chat.id));
}

/** The card a chat posted under this key; null when it has none. */
export async function getSessionDecisionCard(
  db: Database,
  input: { workspaceId: string; sessionId: string; key: string },
): Promise<DecisionCardRow | null> {
  const [card] = await withWorkspaceRls(db, input.workspaceId, (tx) =>
    readCards(tx, input.workspaceId, { sessionId: input.sessionId, key: input.key }),
  );
  return card ?? null;
}

/**
 * A chat's cards, those that wait first and then the latest, up to `limit` and
 * each with its newest `answers`; and how many cards it has.
 */
export async function listSessionDecisionCards(
  db: Database,
  input: { workspaceId: string; sessionId: string; limit: number; answers: number },
): Promise<{ cards: DecisionCardRow[]; total: number }> {
  return await withWorkspaceRls(db, input.workspaceId, async (tx) => {
    const cards = await readCards(
      tx,
      input.workspaceId,
      { sessionId: input.sessionId, newest: input.limit },
      input.answers,
    );
    if (cards.length < input.limit) return { cards, total: cards.length };
    const [count] = await tx
      .select({ total: sql<number>`count(*)::integer` })
      .from(decisionCards)
      .where(
        and(
          eq(decisionCards.workspaceId, input.workspaceId),
          eq(decisionCards.sessionId, input.sessionId),
        ),
      );
    return { cards, total: count?.total ?? cards.length };
  });
}

export type DecisionCardPlaceRow = {
  cardId: string;
  workspaceId: string;
  kind: DecisionCardKind;
  open: boolean;
  awayUntil: string | null;
  priority: DecisionCardPriority;
  /** Whether `priority` is the person's own choice. */
  priorityByPerson: boolean;
  /** The deadline, or when its agent goes on without them, whichever comes first. */
  decideBy: string | null;
  createdAt: string;
};

/** The person's places in stack order, then what was settled lately, newest first. */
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
        sql`case when not ${decisionCardPlaces.open} then ${decisionCardPlaces.updatedAt} end desc`,
        ...stackOrder(),
      );
    return rows.map((row) => ({
      cardId: row.cardId,
      workspaceId: row.workspaceId,
      kind: row.kind,
      open: row.open,
      awayUntil: row.awayUntil?.toISOString() ?? null,
      priority: row.priority,
      priorityByPerson: row.priorityByPerson,
      decideBy: row.decideBy?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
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
  /** Only each card's newest answers; all of them when omitted. */
  answers: number | null = null,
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
      readCards(tx, workspaceId, { ids }, answers),
    );
    for (const card of found) cards.set(card.id, card);
  }
  return places.flatMap((place) => {
    const card = cards.get(place.cardId);
    if (!card) return [];
    const { awayUntil, priority, priorityByPerson } = place;
    const priorityReason = card.priorityReasons[subjectId] ?? null;
    return [{ ...card, awayUntil, priority, priorityByPerson, priorityReason }];
  });
}

/**
 * Which chat each of these chats was started from, and those in turn: `id` was
 * started from `sessionId`. Each workspace is read as the person, so a chat
 * they can't open ends the way up.
 */
export async function readSessionParents(
  db: Database,
  subjectId: string,
  chats: ReadonlyArray<{ workspaceId: string; sessionId: string }>,
): Promise<Array<{ workspaceId: string; id: string; sessionId: string }>> {
  const byWorkspace = new Map<string, Set<string>>();
  for (const { workspaceId, sessionId } of chats) {
    const ids = byWorkspace.get(workspaceId) ?? new Set();
    byWorkspace.set(workspaceId, ids.add(sessionId));
  }
  const parents: Array<{ workspaceId: string; id: string; sessionId: string }> = [];
  for (const [workspaceId, ids] of byWorkspace) {
    const rows = await withWorkspaceSubjectRls(db, workspaceId, subjectId, (tx) =>
      // Each chat is read once, also one that many of them stand under.
      rawRows<{ id: string; parent_id: string }>(
        tx,
        sql`
          with recursive up(id, parent_id) as (
            select ${sessions.id}, ${sessions.parentSessionId}
            from ${sessions}
            where ${sessions.workspaceId} = ${workspaceId} and ${anyOf(sessions.id, [...ids])}
            union
            select parent.id, parent.parent_session_id
            from up
            join ${sessions} parent
              on parent.workspace_id = ${workspaceId} and parent.id = up.parent_id
          )
          select up.id, up.parent_id
          from up
          join up parent on parent.id = up.parent_id`,
      ),
    );
    parents.push(...rows.map((row) => ({ workspaceId, id: row.id, sessionId: row.parent_id })));
  }
  return parents;
}

/** Nobody can see, answer or withdraw a card in a workspace without this. */
export const cardsTurnedOn = sql`${workspaces.settings} -> 'decisionCardsEnabled' = 'true'::jsonb`;

/** Whether this workspace has decision cards turned on, inside a transaction of its own. */
export async function workspaceHasDecisionCardsTx(
  tx: Database,
  workspaceId: string,
): Promise<boolean> {
  const [on] = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(and(eq(workspaces.id, workspaceId), cardsTurnedOn))
    .limit(1);
  return on !== undefined;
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
      .where(and(eq(workspaces.accountId, accountId), cardsTurnedOn));
    return rows.map((row) => row.id);
  });
}

/** A waiting card in someone's stack, without what it says. */
export type DecisionStackEntry = DecisionCardPlaceRow & {
  sessionId: string;
  key: string;
  /** Whether only its owner can see the card's chat. */
  sessionPrivate: boolean;
};

/**
 * The person's waiting cards from the top, as they themselves see them. A card
 * whose chat is no longer theirs to open, or whose workspace they left or turned
 * cards off, keeps its place but isn't among them. With `workspaceId`, only that
 * workspace's cards.
 */
export async function readDecisionStack(
  db: Database,
  scope: StackScope & { workspaceId?: string },
): Promise<DecisionStackEntry[]> {
  const places = (await listDecisionCardPlaces(db, scope)).filter(
    (place) =>
      place.open && (scope.workspaceId === undefined || place.workspaceId === scope.workspaceId),
  );
  const seen = new Map<string, Pick<DecisionStackEntry, "sessionId" | "key" | "sessionPrivate">>();
  const on = new Set(
    places.length === 0 ? [] : await listWorkspacesWithDecisionCards(db, scope.accountId),
  );
  for (const workspaceId of new Set(places.map((place) => place.workspaceId))) {
    if (!on.has(workspaceId)) continue;
    if (await namedSubjectLeftWorkspace(db, { ...scope, workspaceId })) continue;
    const ids = places.flatMap((place) =>
      place.workspaceId === workspaceId ? [place.cardId] : [],
    );
    const cards = await withWorkspaceSubjectRls(db, workspaceId, scope.subjectId, (tx) =>
      tx
        .select({
          id: decisionCards.id,
          sessionId: decisionCards.sessionId,
          key: decisionCards.cardKey,
          visibility: sessions.visibility,
        })
        .from(decisionCards)
        .innerJoin(
          sessions,
          and(
            eq(sessions.workspaceId, decisionCards.workspaceId),
            eq(sessions.id, decisionCards.sessionId),
          ),
        )
        .where(
          and(
            eq(decisionCards.workspaceId, workspaceId),
            anyOf(decisionCards.id, ids),
            isNull(sessions.archivedAt),
            isNull(sessions.contentArchiveState),
          ),
        ),
    );
    for (const { id, visibility, ...card } of cards) {
      seen.set(id, { ...card, sessionPrivate: visibility === "user_private" });
    }
  }
  return places.flatMap((place) => {
    const card = seen.get(place.cardId);
    return card ? [{ ...place, ...card }] : [];
  });
}

/**
 * Whether a queued phone alert about a card may still go out: the alert is
 * there, the workspace still has cards turned on, and its person can still open
 * the chat. Deleting a chat takes its alerts along, not what was queued from
 * them.
 */
export async function decisionCardAlertStands(
  db: Database,
  input: { workspaceId: string; subjectId: string; cardId: string; alertKey: string },
): Promise<boolean> {
  const [alert] = await withWorkspaceSubjectRls(
    db,
    input.workspaceId,
    input.subjectId,
    (tx) =>
      tx
        .select({ accountId: decisionCardAlerts.accountId })
        .from(decisionCardAlerts)
        .innerJoin(workspaces, eq(workspaces.id, decisionCardAlerts.workspaceId))
        .where(
          and(
            eq(decisionCardAlerts.workspaceId, input.workspaceId),
            eq(decisionCardAlerts.cardId, input.cardId),
            eq(decisionCardAlerts.subjectId, input.subjectId),
            eq(decisionCardAlerts.alertKey, input.alertKey),
            cardsTurnedOn,
          ),
        ),
    undefined,
    "none",
  );
  if (!alert) return false;
  return !(await namedSubjectLeftWorkspace(db, { ...input, accountId: alert.accountId }));
}

export type DecisionCardKeeper = { workspaceId: string; sessionId: string };

/** The chat the person chose as keeper; stored for older clients, it does nothing (2231). */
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

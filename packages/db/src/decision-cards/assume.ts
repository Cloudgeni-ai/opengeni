import type { DecisionCardDraft, SessionEvent } from "@opengeni/contracts";
import { and, eq, ne, sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { decisionCards, sessions, workspaces } from "../schema";
import { sameSessionCausalAuthorityTx } from "../sessions/background-command-settlement";
import { addSessionSystemUpdateWithSourceMutation } from "../sessions/system-updates";
import { cardsTurnedOn } from "./read";
import { assumeDecisionCardInTransaction, withdrawDecisionCardsInTransaction } from "./write";

// A card that says what its agent goes on with, and from when, closes by itself
// at that time (docs/decision-cards.md). Closing it and waking its chat share a
// transaction, so either both happen or neither does, and the card's row lock
// decides between this and an answer given at the same moment. Where cards were
// turned off, nobody can answer: every waiting decision is taken back, whatever
// its time, and its agent is told to ask in its chat instead of going on.

const DUE_ROUTINE = "opengeni_private.list_due_decision_cards_v1(integer)";

type SessionScope = { accountId: string; workspaceId: string; sessionId: string };

export type DueDecisionCard = SessionScope & {
  cardId: string;
  revision: number;
};

/** False while the database withholds the list from the runtime (2233). */
export async function decisionCardAssumptionsAvailable(db: Database): Promise<boolean> {
  const [routine] = await rawRows<{ granted: boolean | null }>(
    db,
    sql`select has_function_privilege(to_regprocedure(${DUE_ROUTINE})::oid, 'EXECUTE') as granted`,
  );
  return routine?.granted === true;
}

/**
 * Waiting cards of every workspace whose own time has come, the longest due
 * first, then decisions that wait where cards were turned off (2235).
 */
export async function listDueDecisionCards(
  db: Database,
  limit: number,
): Promise<DueDecisionCard[]> {
  const rows = await rawRows<{
    account_id: string;
    workspace_id: string;
    session_id: string;
    card_id: string;
    revision: number;
  }>(
    db,
    sql`select account_id, workspace_id, session_id, card_id, revision
      from opengeni_private.list_due_decision_cards_v1(${limit}::integer)`,
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    cardId: row.card_id,
    revision: row.revision,
  }));
}

/** The card was answered, changed or closed meanwhile, or its chat was archived. */
class DecisionCardNotDueError extends Error {
  readonly name = "DecisionCardNotDueError";
}

const clockText = (at: Date): string => `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;

type ReadCard = typeof decisionCards.$inferSelect;
type Assume = NonNullable<DecisionCardDraft["assume"]>;

/** Decisions of one chat that a single update tells its agent about. */
const CLOSED_TOGETHER = 20;

const cardsAreOn = sql<boolean>`${cardsTurnedOn} is true`;

/** Read again as a card closes: the setting may have changed since it was listed. */
async function cardsOnIn(tx: Database, chat: SessionScope): Promise<boolean> {
  const [workspace] = await tx
    .select({ on: cardsAreOn })
    .from(workspaces)
    .where(eq(workspaces.id, chat.workspaceId));
  return workspace?.on === true;
}

const named = (card: ReadCard): string =>
  `${JSON.stringify(card.title)} (key ${JSON.stringify(card.cardKey)})`;

/** What closing a card tells its agent, and how it closes. */
type Closing = {
  dedupeKey: string;
  summary: string;
  deadlineAt: Date;
  decisionCard?: {
    cardId: string;
    key: string;
    revision: number;
    pick: string;
    choiceId: string | null;
  };
  close: (tx: Database) => Promise<boolean>;
};

/** Its time came without an answer: it closes with what its agent goes on with. */
function assumes(chat: SessionScope, card: ReadCard, assume: Assume, at: Date): Closing {
  const { id: cardId, revision } = card;
  return {
    dedupeKey: `decision-card-assumed:${cardId}:${revision}`,
    summary: `Nobody answered your decision card ${named(card)} by ${clockText(at)}, so it closed with what you said you would go on with: ${assume.pick}. Carry on with that. If they change it later, you get a message from them.`,
    deadlineAt: at,
    decisionCard: {
      cardId,
      key: card.cardKey,
      revision,
      pick: assume.pick,
      choiceId: assume.choiceId ?? null,
    },
    close: async (tx) =>
      (await cardsOnIn(tx, chat)) &&
      (await assumeDecisionCardInTransaction(tx, { ...chat, cardId, revision })) !== null,
  };
}

/** Cards were turned off: everything the chat still asks is taken back, all or nothing. */
function takesBack(chat: SessionScope, card: ReadCard, cards: ReadCard[]): Closing {
  const one = cards.length === 1;
  return {
    dedupeKey: `decision-cards-off:${card.id}:${card.revision}`,
    summary: `Decision cards were turned off in this workspace, so your ${one ? "card" : "cards"} ${cards.map(named).join(", ")} ${one ? "is" : "are"} closed. The person may not have been able to answer, and nothing was decided. Don't go on with anything you said you would do without an answer: ask them in your reply first.`,
    deadlineAt: new Date(),
    close: async (tx) =>
      !(await cardsOnIn(tx, chat)) &&
      (await withdrawDecisionCardsInTransaction(
        tx,
        chat,
        cards,
        "Decision cards were turned off before this was answered.",
      )),
  };
}

/**
 * Close one listed card and tell its agent: with what the agent said it would go
 * on with once its time has come, or, where cards were turned off, taken back
 * together with the chat's other waiting decisions. Returns the chat events to
 * publish; null when there was nothing to do any more. A cancelled chat's cards
 * close too, without waking anything.
 */
export async function settleDueDecisionCard(
  db: Database,
  due: DueDecisionCard,
): Promise<SessionEvent[] | null> {
  const { cardId, revision, ...chat } = due;
  const read = await withWorkspaceRls(db, chat.workspaceId, async (tx) => {
    const [found] = await tx
      .select({ card: decisionCards, cardsOn: cardsAreOn })
      .from(decisionCards)
      .innerJoin(workspaces, eq(workspaces.id, decisionCards.workspaceId))
      .where(and(eq(decisionCards.workspaceId, chat.workspaceId), eq(decisionCards.id, cardId)))
      .limit(1);
    if (!found || found.card.revision !== revision || found.card.state !== "waiting") return null;
    const { card, cardsOn } = found;
    const authority = card.postedTurnId
      ? await sameSessionCausalAuthorityTx(tx, { ...chat, turnId: card.postedTurnId })
      : null;
    if (cardsOn) {
      const { assume } = card.content as { assume?: Assume };
      return assume && card.assumeAt
        ? { card, authority, closing: assumes(chat, card, assume, card.assumeAt) }
        : null;
    }
    const others = await tx
      .select()
      .from(decisionCards)
      .where(
        and(
          eq(decisionCards.workspaceId, chat.workspaceId),
          eq(decisionCards.sessionId, chat.sessionId),
          eq(decisionCards.state, "waiting"),
          eq(decisionCards.kind, "decision"),
          ne(decisionCards.id, cardId),
        ),
      )
      .orderBy(decisionCards.createdAt, decisionCards.id)
      .limit(CLOSED_TOGETHER - 1);
    return { card, authority, closing: takesBack(chat, card, [card, ...others]) };
  });
  if (!read) return null;
  const { card, authority, closing } = read;
  const close = async (tx: Database): Promise<void> => {
    if (!(await closing.close(tx))) throw new DecisionCardNotDueError();
  };
  try {
    const result = await addSessionSystemUpdateWithSourceMutation(
      db,
      {
        ...chat,
        kind: "session_wait_timeout",
        personalConnectionDelegations: authority?.personalConnectionDelegations ?? [],
        mcpAccountBindings: authority?.mcpAccountBindings ?? null,
        // Missing causal authority resolves the shared pool on insert.
        ...(authority
          ? {
              xaiProviderAccountAuthoritySnapshot: authority.xaiProviderAccountAuthoritySnapshot,
              claudeProviderAccountAuthoritySnapshot:
                authority.claudeProviderAccountAuthoritySnapshot,
              subscriptionAuthority: authority.subscriptionAuthority,
            }
          : {}),
        lineage: authority?.lineage ?? {},
        classification: "info",
        sourceId: cardId,
        dedupeKey: closing.dedupeKey,
        summary: closing.summary,
        payload: {
          type: "session_wait_timeout",
          waitTurnId: card.postedTurnId ?? cardId,
          deadlineAt: closing.deadlineAt.toISOString(),
          reason: card.title,
          ...(closing.decisionCard ? { decisionCard: closing.decisionCard } : {}),
        },
      },
      async (tx, _wakeEventId, _updateId, rejection) => {
        if (rejection === null) return;
        // An archived chat's card waits until the chat is restored.
        const [session] = await tx
          .select({ archivedAt: sessions.archivedAt, stored: sessions.contentArchiveState })
          .from(sessions)
          .where(and(eq(sessions.workspaceId, chat.workspaceId), eq(sessions.id, chat.sessionId)));
        if (!session || session.archivedAt || session.stored) throw new DecisionCardNotDueError();
        await close(tx);
      },
      { prepareSource: close },
    );
    return result.reason === "session_cancelled" ? [] : result.events;
  } catch (error) {
    if (error instanceof DecisionCardNotDueError) return null;
    throw error;
  }
}

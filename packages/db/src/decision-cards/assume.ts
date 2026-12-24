import type { DecisionCardDraft, SessionEvent } from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import { type Database, rawRows, withWorkspaceRls } from "../database";
import { decisionCards, sessions } from "../schema";
import { sameSessionCausalAuthorityTx } from "../sessions/background-command-settlement";
import { addSessionSystemUpdateWithSourceMutation } from "../sessions/system-updates";
import { assumeDecisionCardInTransaction } from "./write";

// A card that says what its agent goes on with, and from when, closes by itself
// at that time (docs/decision-cards.md). Closing it and waking its chat share a
// transaction, so either both happen or neither does, and the card's row lock
// decides between this and an answer given at the same moment.

const DUE_ROUTINE = "opengeni_private.list_due_decision_cards_v1(integer)";

export type DueDecisionCard = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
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

/** Waiting cards of every workspace whose own time has come, the longest due first. */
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

/**
 * Close one due card with what its agent said it would go on with, and tell the
 * agent. Returns the chat events to publish; null when there was nothing to do
 * any more. A cancelled chat's card closes too, without waking anything.
 */
export async function settleDueDecisionCard(
  db: Database,
  due: DueDecisionCard,
): Promise<SessionEvent[] | null> {
  const { cardId, revision, ...chat } = due;
  const [read] = await withWorkspaceRls(db, chat.workspaceId, async (tx) => {
    const [card] = await tx
      .select()
      .from(decisionCards)
      .where(and(eq(decisionCards.workspaceId, chat.workspaceId), eq(decisionCards.id, cardId)))
      .limit(1);
    if (!card) return [];
    const authority = card.postedTurnId
      ? await sameSessionCausalAuthorityTx(tx, { ...chat, turnId: card.postedTurnId })
      : null;
    return [{ card, authority }];
  });
  const assume = (read?.card.content as { assume?: DecisionCardDraft["assume"] } | undefined)
    ?.assume;
  if (!read || read.card.revision !== revision || !read.card.assumeAt || !assume) return null;
  const { card, authority } = read;
  const assumeAt = read.card.assumeAt;
  const close = async (tx: Database): Promise<void> => {
    if (!(await assumeDecisionCardInTransaction(tx, { ...chat, cardId, revision }))) {
      throw new DecisionCardNotDueError();
    }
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
        dedupeKey: `decision-card-assumed:${cardId}:${revision}`,
        summary: `Nobody answered your decision card ${JSON.stringify(card.title)} (key ${JSON.stringify(card.cardKey)}) by ${clockText(assumeAt)}, so it closed with what you said you would go on with: ${assume.pick}. Carry on with that. If they change it later, you get a message from them.`,
        payload: {
          type: "session_wait_timeout",
          waitTurnId: card.postedTurnId ?? cardId,
          deadlineAt: assumeAt.toISOString(),
          reason: card.title,
          decisionCard: {
            cardId,
            key: card.cardKey,
            revision,
            pick: assume.pick,
            choiceId: assume.choiceId ?? null,
          },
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

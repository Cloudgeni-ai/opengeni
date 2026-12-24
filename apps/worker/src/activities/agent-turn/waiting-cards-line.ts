import { DECISION_CARD_ANSWER_EVENT_PREFIX } from "@opengeni/core";
import { type Database, getSessionInboxRecipient, listSessionDecisionCards } from "@opengeni/db";
import { type HistoryRow, lastStandingLine, sendStandingLine } from "./standing-line";

const STARTS = "[Opengeni cards] Your cards that wait for this person: ";
const ENDS =
  "When a message of theirs answers one, record it with decision_card, action answer, in their words.";

/** How many the line names; `list` shows the rest. */
const NAMED = 5;

export type WaitingCard = { key: string; title: string };

/** Whether a turn starts with words a person wrote in the chat, not with a card's own answer. */
export const mayAnswerWaitingCard = (trigger: {
  type: string;
  clientEventId?: string | null | undefined;
}): boolean =>
  trigger.type === "user.message" &&
  !trigger.clientEventId?.startsWith(DECISION_CARD_ANSWER_EVENT_PREFIX);

/**
 * What a turn's operational notice says when a person writes in a chat whose
 * cards wait for them, or undefined. Someone who answers in the chat would
 * otherwise leave the card standing. The same cards are named once, and again
 * after a compaction.
 */
export function waitingCardsLine(input: {
  rows: readonly HistoryRow[];
  turnId: string | undefined;
  cards: readonly WaitingCard[];
  /** Whether this turn's notice says anything else. */
  besideOtherNotes: boolean;
}): string | undefined {
  const { cards } = input;
  if (cards.length === 0) return undefined;
  // Quoted, so whatever a title says stays on the one line, inside its quotes.
  const named = cards
    .slice(0, NAMED)
    .map(({ key, title }) => `${JSON.stringify(key)} (${JSON.stringify(title)})`);
  const more = cards.length > NAMED ? ` and ${cards.length - NAMED} more, see action list` : "";
  const last = lastStandingLine(input.rows, input.turnId, (line) => line.startsWith(STARTS));
  return sendStandingLine(
    last,
    `${STARTS}${named.join(", ")}${more}. ${ENDS}`,
    input.besideOtherNotes,
  );
}

/** The chat's cards that ask the turn's person something, and did when they wrote. */
export async function readWaitingCards(
  db: Database,
  input: { workspaceId: string; sessionId: string; turnId: string; writtenAt: string },
): Promise<WaitingCard[]> {
  const [person, { cards }] = await Promise.all([
    getSessionInboxRecipient(db, input.workspaceId, input.sessionId, input.turnId),
    listSessionDecisionCards(db, { ...input, limit: 20, answers: 0 }),
  ]);
  if (!person) return [];
  return cards.filter(
    (card) =>
      card.state === "waiting" &&
      card.kind === "decision" &&
      card.deciders.includes(person.subjectId) &&
      // One this turn posted before it was retried is not what they answered.
      Date.parse(card.updatedAt) <= Date.parse(input.writtenAt),
  );
}

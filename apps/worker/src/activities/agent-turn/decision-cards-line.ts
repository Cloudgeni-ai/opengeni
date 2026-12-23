import { lastStandingLine, sendStandingLine, type HistoryRow } from "./standing-line";

export const CARDS_ON_LINE =
  "[Opengeni cards] Decision cards are on. When the person you work for should decide or know something, post a card with decision_card; find it with tool search if it isn't loaded. notify_user and notification_withdraw are gone here, also where earlier text or a Skill names them: use a card, kind fyi for news. Keep request_human_input for secrets and for an answer this turn can't go on without, and set_waiting_on for waits on other people. This holds until a later [Opengeni cards] line.";
export const CARDS_OFF_LINE =
  "[Opengeni cards] Decision cards are off. Use notify_user and request_human_input again. This holds until a later [Opengeni cards] line.";

const LINES: ReadonlySet<string> = new Set([CARDS_ON_LINE, CARDS_OFF_LINE]);

/**
 * What this turn's operational notice says about decision cards, or undefined.
 * Tool search shows the model neither the card tool nor that notifications
 * left, so a chat whose cards replace them is told once. Nothing is ever said
 * in a chat that never had cards.
 */
export function decisionCardsLine(input: {
  rows: readonly HistoryRow[];
  turnId: string | undefined;
  /** The chat's cards stand in for its notifications (`decisionCardsReplaceNotices`). */
  replaceNotices: boolean;
  /** Whether this turn's notice says anything else. */
  besideOtherNotes: boolean;
}): string | undefined {
  const last = lastStandingLine(input.rows, input.turnId, LINES);
  const line = input.replaceNotices ? CARDS_ON_LINE : last ? CARDS_OFF_LINE : undefined;
  return sendStandingLine(last, line, input.besideOtherNotes);
}

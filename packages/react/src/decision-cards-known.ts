// What an app needs before it loads decision cards (docs/decision-cards.md):
// where a device keeps them, and how many need the person. Small on purpose:
// every chat loads this, and only someone who has cards the rest.
import type { DecisionCardStorage, DecisionStackSnapshot } from "./decision-cards-model";

/** Where an app keeps answers that have not reached the server, one entry per person. */
export const DECISION_CARDS_UNSENT_PREFIX = "opengeni:decision-cards:unsent:";
/** Where an app keeps what the person wrote on cards and has not sent, one entry per person. */
export const DECISION_CARDS_DRAFTS_PREFIX = "opengeni:decision-cards:drafts:";
/** Whether the person had decision cards last time, so an app opens on the right screen. */
export const DECISION_CARDS_ENABLED_PREFIX = "opengeni:decision-cards:enabled:";

/** How often someone without decision cards is asked about again when nothing hints at a change. */
export const DECISION_CARDS_OFF_RECHECK_MS = 5 * 60_000;

/** Whether the person had decision cards when this device last asked; null when it doesn't know. */
export function decisionCardsRemembered(
  storage: DecisionCardStorage | null | undefined,
  subjectId: string,
): boolean | null {
  try {
    const known = storage?.getItem(`${DECISION_CARDS_ENABLED_PREFIX}${subjectId}`) ?? null;
    return known === null ? null : known === "1";
  } catch {
    return null;
  }
}

/** How many cards wait on the person: what an app's badge counts. Things to know don't. */
export function decisionCardsNeedingYou(
  stack: Pick<DecisionStackSnapshot, "enabled" | "waiting"> | null,
): number {
  return stack?.enabled ? stack.waiting.filter((card) => card.kind === "decision").length : 0;
}

// The little an app needs of decision cards where a person may have none: what
// it remembers about them, and how cards and the inbox share one count. The
// stack itself (decision-cards-model.ts) can then load only where it is used.
import type { DecisionStackSnapshot } from "./decision-cards-model";

/** Where unsent answers are kept, so they survive a restart of the app. */
export type DecisionCardStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

/** Where an app keeps answers that have not reached the server, one entry per person. */
export const DECISION_CARDS_UNSENT_PREFIX = "opengeni:decision-cards:unsent:";
/** Whether the person had decision cards last time, so an app opens on the right screen. */
const ENABLED_PREFIX = "opengeni:decision-cards:enabled:";

/** How often someone without decision cards is asked about again when nothing hints at a change. */
export const DECISION_CARDS_OFF_RECHECK_MS = 5 * 60_000;

/** Whether the person had cards last time on this device; null when that isn't known. */
export function rememberedDecisionCards(
  storage: DecisionCardStorage | null | undefined,
  subjectId: string,
): boolean | null {
  try {
    const known = storage?.getItem(`${ENABLED_PREFIX}${subjectId}`) ?? null;
    return known === null ? null : known === "1";
  } catch {
    return null;
  }
}

export function rememberDecisionCards(
  storage: DecisionCardStorage | null | undefined,
  subjectId: string,
  enabled: boolean,
): void {
  try {
    storage?.setItem(`${ENABLED_PREFIX}${subjectId}`, enabled ? "1" : "0");
  } catch {
    // Only the first moment of the next start depends on it.
  }
}

/** How many cards wait on the person: what an app's badge counts. Things to know don't. */
export function decisionCardsNeedingYou(
  stack: Pick<DecisionStackSnapshot, "enabled" | "needsYou"> | null,
): number {
  return stack?.enabled ? stack.needsYou : 0;
}

/**
 * The entries of an inbox that aren't in the stack too. A question or an
 * approval that is a card there is shown and counted once, as a card.
 */
export function entriesBesideCards<Entry extends { id: string }>(
  entries: readonly Entry[],
  stack: Pick<DecisionStackSnapshot, "enabled" | "requestIds"> | null,
): readonly Entry[] {
  if (!stack?.enabled || stack.requestIds.size === 0) return entries;
  return entries.filter((entry) => !stack.requestIds.has(entry.id));
}

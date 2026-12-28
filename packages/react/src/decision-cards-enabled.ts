// The little an app needs of decision cards where a person may have none: what
// it remembers about them, and how cards and the inbox share one count. The
// stack itself (decision-cards-model.ts) can then load only where it is used.
import type { DecisionCard } from "@opengeni/sdk";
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

/** Whether they want every workspace's cards on this device, where an app else shows one at a time. */
const EVERYWHERE_PREFIX = "opengeni:decision-cards:all-workspaces:";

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

/** Whether the person chose to see every workspace's cards on this device. */
export function rememberedAllWorkspaces(
  storage: DecisionCardStorage | null | undefined,
  subjectId: string,
): boolean {
  try {
    return Boolean(storage?.getItem(`${EVERYWHERE_PREFIX}${subjectId}`));
  } catch {
    return false;
  }
}

export function rememberAllWorkspaces(
  storage: DecisionCardStorage | null | undefined,
  subjectId: string,
  all: boolean,
): void {
  try {
    if (all) storage?.setItem(`${EVERYWHERE_PREFIX}${subjectId}`, "1");
    else storage?.removeItem(`${EVERYWHERE_PREFIX}${subjectId}`);
  } catch {
    // It holds until the page is closed.
  }
}

/** How many cards wait on the person: what an app's badge counts. Things to know don't. */
export function decisionCardsNeedingYou(
  stack: Pick<DecisionStackSnapshot, "enabled" | "needsYou"> | null,
): number {
  return stack?.enabled ? stack.needsYou : 0;
}

/**
 * The entries of the workspace the person looks at alone in the stack; all of
 * them without cards, or while they look at every workspace.
 */
export function entriesInScope<Entry extends { workspaceId: string }>(
  entries: readonly Entry[],
  stack: Pick<DecisionStackSnapshot, "enabled" | "here"> | null,
): readonly Entry[] {
  const only = stack?.enabled ? stack.here.workspaceId : null;
  return only ? entries.filter((entry) => entry.workspaceId === only) : entries;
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

/** Whether a chat is this one or stands below it, at any depth. */
export function chatStandsUnder(
  sessionId: string,
  chat: string,
  parents: ReadonlyMap<string, string>,
): boolean {
  let at: string | undefined = sessionId;
  // Never further up than there are chats, should one ever stand under itself.
  for (let left = parents.size; at !== undefined && at !== chat && left > 0; left -= 1) {
    at = parents.get(at);
  }
  return at === chat;
}

/**
 * What waits for the person in this chat and the chats below it, in the
 * stack's order: the cards `DecisionStackStore.enterChat` shows.
 */
export function decisionCardsInChat(
  stack: Pick<DecisionStackSnapshot, "everywhere" | "sessionParents">,
  sessionId: string,
): readonly DecisionCard[] {
  return stack.everywhere.filter((card) =>
    chatStandsUnder(card.sessionId, sessionId, stack.sessionParents),
  );
}

/**
 * Whether each of these questions and approvals, by its id in this chat, is the
 * person's own card there, or was one until they answered it a moment ago.
 */
export function requestsAreCardsInChat(
  stack: Pick<DecisionStackSnapshot, "everywhere" | "unsent">,
  sessionId: string,
  sourceKeys: readonly string[],
): boolean {
  const cards = [...stack.everywhere, ...[...stack.unsent.values()].map((move) => move.request)];
  return sourceKeys.every((sourceKey) =>
    cards.some((card) => card?.sessionId === sessionId && card.request?.sourceKey === sourceKey),
  );
}

// Messages an account wrote without a connection wait in its own on-device
// storage (`opengeni:native:<account>:`) until they are sent. Signing out
// deletes them with the rest of what the account left in flight, so nothing
// of theirs is sent, or shown, after they leave.

import {
  DECISION_CARDS_DRAFTS_PREFIX,
  DECISION_CARDS_UNSENT_PREFIX,
  forgetDecisionCardDrafts,
} from "@opengeni/react/decision-cards-model";

/** The storage this needs: the app's AsyncStorage. */
export interface UnsentStorage {
  getAllKeys(): Promise<readonly string[]>;
  multiRemove(keys: readonly string[]): Promise<void>;
}

/** Keys kept in flight: unsent messages, unconfirmed sends, and answers and words on cards. */
const IN_FLIGHT_PREFIXES = [
  "opengeni.optimistic-sends.v1:",
  "opengeni.pending-composer.v1:",
  DECISION_CARDS_UNSENT_PREFIX,
  DECISION_CARDS_DRAFTS_PREFIX,
];

/** What signing out says about cards with an answer or words that haven't been sent; empty for none. */
export function unsentCardsWarning(count: number): string {
  if (count === 0) return "";
  return `\n\nWhat you answered or wrote on ${count === 1 ? "1 card" : `${count} cards`} hasn't been sent and will be deleted.`;
}

/** Delete what the account wrote and never sent from the device. Never throws. */
export async function forgetAccountUnsentMessages(
  storage: UnsentStorage,
  account: { id: string; subjectId: string },
): Promise<void> {
  // Their own versions of the texts on cards are only in memory.
  forgetDecisionCardDrafts(account.subjectId);
  const namespace = `opengeni:native:${account.id}:`;
  try {
    const keys = (await storage.getAllKeys()).filter(
      (key) =>
        key.startsWith(namespace) &&
        IN_FLIGHT_PREFIXES.some((prefix) => key.startsWith(prefix, namespace.length)),
    );
    if (keys.length > 0) await storage.multiRemove(keys);
  } catch {
    // Storage that cannot be read holds nothing this can delete.
  }
}

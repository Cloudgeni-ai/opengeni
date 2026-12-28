// What the desktop announces from the person's stack of decision cards. Pure,
// so it is tested without Electron. The rules are the phone's
// (docs/decision-cards.md, "Alerts").

import type { DecisionCard, ListDecisionCardsResponse } from "@opengeni/sdk";
import type { AppWebPaths } from "@opengeni/sdk/app-links";

/** How far this computer's clock may be behind the server that brings cards back. */
const CLOCK_SKEW_MS = 60_000;

/** A card as the last reading left it. */
interface SeenCard {
  revision: number;
  /** From the top among the waiting cards; null when it wasn't waiting. */
  place: number | null;
  awayUntil: string | null;
}

export interface CardsSeen {
  cards: Map<string, SeenCard>;
  /** The revision each card was announced with, so none is announced twice. */
  announced: Map<string, number>;
}

export interface CardsDiff {
  announce: DecisionCard[];
  /** Cards that no longer wait, whose banners should leave Notification Center. */
  retract: string[];
  seen: CardsSeen;
}

/** How many decisions wait on the person; things to know don't count. */
export function cardsBadgeCount(response: ListDecisionCardsResponse): number {
  if (!response.enabled) return 0;
  return response.cards.filter((card) => card.state === "waiting" && card.kind === "decision")
    .length;
}

/**
 * Compare a fresh stack with the last one. The first reading only records.
 * After that a decision is announced when it lands on top: posted or asked
 * again there, or moved above a card that still waits. One that is on top only
 * because those above it were answered is not news. A card the person put away
 * is announced when its time comes, wherever it stands.
 */
export function diffCards(
  previous: CardsSeen | null,
  response: ListDecisionCardsResponse,
  now: number,
): CardsDiff {
  const waiting = response.enabled ? response.cards.filter((card) => card.state === "waiting") : [];
  const places = new Map(waiting.map((card, place) => [card.id, place]));
  const cards = new Map<string, SeenCard>();
  for (const card of response.enabled ? response.cards : []) {
    const place = places.get(card.id) ?? null;
    cards.set(card.id, { revision: card.revision, place, awayUntil: card.awayUntil });
  }
  const seen: CardsSeen = { cards, announced: new Map() };
  for (const [id, revision] of previous?.announced ?? []) {
    if (cards.has(id)) seen.announced.set(id, revision);
  }
  if (!previous) return { announce: [], retract: [], seen };

  const landed = (card: DecisionCard): boolean => {
    if (places.get(card.id) !== 0 || seen.announced.get(card.id) === card.revision) return false;
    const before = previous.cards.get(card.id);
    if (!before || before.revision !== card.revision) return true;
    // Back unchanged, the person took back an answer or a delay themselves.
    if (before.place === null) return false;
    const wasAt = before.place;
    return waiting.some((other) => {
      const place = previous.cards.get(other.id)?.place ?? null;
      return place !== null && place < wasAt;
    });
  };
  const returned = (card: DecisionCard): boolean => {
    const before = previous.cards.get(card.id);
    if (!before || before.place !== null || before.awayUntil === null) return false;
    return Date.parse(before.awayUntil) <= now + CLOCK_SKEW_MS;
  };
  const announce = waiting.filter(
    (card) => card.kind === "decision" && (landed(card) || returned(card)),
  );
  for (const card of announce) seen.announced.set(card.id, card.revision);
  const retract = [...previous.cards]
    .filter(([id, before]) => before.place !== null && !places.has(id))
    .map(([id]) => id);
  return { announce, retract, seen };
}

/** What a card's banner says: who asks, what, and what waiting costs. */
export function cardBanner(
  card: DecisionCard,
  accountLabel: string | null,
): { title: string; subtitle: string; body: string } {
  return {
    title: card.title,
    subtitle: [card.sessionTitle, accountLabel].filter(Boolean).join(" · "),
    body: card.ifYouWait ? `If you wait: ${card.ifYouWait}` : "",
  };
}

/** The in-app path that brings a card on screen. */
export function cardPath(
  card: Pick<DecisionCard, "id" | "workspaceId">,
  paths: AppWebPaths,
): string {
  return `${paths.inbox(card.workspaceId)}?card=${encodeURIComponent(card.id)}`;
}

import type { TimelineItem } from "../types";

/**
 * An agent that is still waiting for a connection often asks for it again, in
 * the same turn or a later one. Only the newest card for the same request
 * stays a full card; earlier ones become a short note, so a chat never piles
 * up copies of the same card. Cards for different connections, Connected
 * Machine cards that name different machines, and Chrome rather than a machine
 * are separate requests. A proposed custom setup is never folded. Within one
 * turn a request shows once: earlier copies there are left out altogether.
 */
export function markRepeatedCapabilityRequests(items: TimelineItem[]): void {
  // The turn of each request's latest card or note kept so far.
  const kept = new Map<string, string | null>();
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    // Cards with inputs stay: two of them can ask for different sites or
    // instances, and one being filled in must not fold away.
    if (
      item.kind !== "auth-needed" ||
      !item.capability ||
      item.setupRequest ||
      item.capability.inputs?.length
    )
      continue;
    const key = `${item.capability.id}:${item.purpose ?? ""}:${item.requestedSandboxId ?? ""}`;
    if (!kept.has(key)) {
      kept.set(key, item.turnId);
    } else if (item.turnId !== null && kept.get(key) === item.turnId) {
      items.splice(index, 1);
    } else {
      item.askedAgainLater = true;
      kept.set(key, item.turnId);
    }
  }
}

/**
 * The same connected account asked again for the same additional access
 * (an OAuth step-up), or null for any other card.
 */
function accessRequestKey(item: TimelineItem): string | null {
  if (
    item.kind !== "auth-needed" ||
    item.reason !== "insufficient_scope" ||
    !item.connectionId ||
    item.capability ||
    item.setupRequest
  )
    return null;
  return `${item.connectionId}\u0000${[...new Set(item.scopes)].sort().join(" ")}`;
}

/**
 * An agent that hits the same missing access again (it retried, or a later
 * message asked for the same action) shows one card: the latest, where the
 * person is reading and which the finished setup continues from. Earlier
 * copies of the same ask are hidden.
 */
export function markRepeatedAccessRequests(items: TimelineItem[]): void {
  const seen = new Set<string>();
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    const key = accessRequestKey(item);
    if (key === null || item.kind !== "auth-needed") continue;
    if (seen.has(key)) item.askedAgainLater = true;
    else seen.add(key);
  }
}

/**
 * A card the person finished from: the chat recorded that setup from it
 * finished (the "capability_setup_completed" input names the card), so the
 * card says it is done instead of offering its action again after a reload.
 * A repeated access request finished from any copy is finished.
 */
export function markFinishedAuthCards(items: TimelineItem[]): void {
  const finishedCards = new Set<string>();
  for (const item of items) {
    if (item.kind !== "machine-input-batch") continue;
    for (const member of item.members) {
      if (member.kind === "capability_setup_completed") finishedCards.add(member.sourceId);
    }
  }
  if (finishedCards.size === 0) return;
  // Per access request, the position of the last card finished from.
  const finishedThrough = new Map<string, number>();
  items.forEach((item, index) => {
    if (item.kind !== "auth-needed" || !finishedCards.has(item.id)) return;
    item.setupFinished = true;
    const key = accessRequestKey(item);
    if (key !== null) finishedThrough.set(key, index);
  });
  // Only copies asked up to the finished one: a later ask means the account
  // still lacked the access, and that card stays actionable.
  items.forEach((item, index) => {
    if (item.kind !== "auth-needed") return;
    const key = accessRequestKey(item);
    const through = key === null ? undefined : finishedThrough.get(key);
    if (through !== undefined && index <= through) item.setupFinished = true;
  });
}

/**
 * Earlier copies of a repeated access request leave the timeline, so no
 * renderer (the stock row or a host's) shows them and they don't hold an
 * older turn open.
 */
export function dropRepeatedAccessRequests(items: TimelineItem[]): void {
  let kept = 0;
  for (const item of items) {
    if (item.kind === "auth-needed" && item.askedAgainLater && accessRequestKey(item) !== null)
      continue;
    items[kept++] = item;
  }
  items.length = kept;
}

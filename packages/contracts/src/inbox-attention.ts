// What the person's inbox asks of them, counted one way everywhere: the API's
// `attention`, the web rail, the desktop Dock and the phone's badge all read
// these functions over the same open items, so no two surfaces disagree.
import { CONNECTION_CARD_NOTICE_PREFIX } from "./connection-card-notice";
import type { DecisionCardRequestKind } from "./notifications";

/** Item kinds that wait on the person, all but a connection card. */
const NEEDS_YOU_KINDS: ReadonlySet<string> = new Set([
  "question",
  "approval",
  "goal_paused",
] satisfies DecisionCardRequestKind[]);

type AttentionEntry = {
  kind: string;
  sourceKey: string;
  unread: boolean;
  snoozedUntil: string | null;
  /** The server's answer (newer APIs); absent from older ones, which are classified here. */
  needsYou?: boolean | undefined;
};

/**
 * Whether an open item waits on the person: a question, an approval, a paused
 * goal, or a connection card the agent is waiting on. Notes, replies and
 * notices are updates.
 */
export function inboxEntryNeedsYou(entry: Pick<AttentionEntry, "kind" | "sourceKey">): boolean {
  return decisionCardRequestKind(entry) !== null;
}

/** What an item asks for in the stack of decision cards; null for one that asks nothing. */
export function decisionCardRequestKind(
  entry: Pick<AttentionEntry, "kind" | "sourceKey">,
): DecisionCardRequestKind | null {
  if (NEEDS_YOU_KINDS.has(entry.kind)) return entry.kind as DecisionCardRequestKind;
  return entry.kind === "notification" && entry.sourceKey.startsWith(CONNECTION_CARD_NOTICE_PREFIX)
    ? "access"
    : null;
}

/** What the person's open inbox asks of them. */
export type InboxAttention = {
  /** Awake items that wait on the person, read or not. */
  needsYou: number;
  /** Awake, unread items that don't: notes, replies and notices. */
  updates: number;
};

/** Counts awake (unsnoozed) entries. */
export function inboxAttention(
  entries: Iterable<AttentionEntry>,
  now: number = Date.now(),
): InboxAttention {
  let needsYou = 0;
  let updates = 0;
  for (const entry of entries) {
    if (entry.snoozedUntil !== null && Date.parse(entry.snoozedUntil) > now) continue;
    if (entry.needsYou ?? inboxEntryNeedsYou(entry)) needsYou += 1;
    else if (entry.unread) updates += 1;
  }
  return { needsYou, updates };
}

/**
 * What a listed inbox asks of the person: its items and notices. Billing
 * notices are not counted (they belong to an organization, and each app
 * decides which organization's it shows). The API's `attention` is this over
 * the response it sends, and every app counts its copy the same way, so a
 * count read from the server and one kept after a local change agree.
 */
export function inboxResponseAttention(
  inbox: {
    items: Iterable<AttentionEntry>;
    notices?: Iterable<AttentionEntry> | undefined;
  },
  now: number = Date.now(),
): InboxAttention {
  return inboxAttention([...inbox.items, ...(inbox.notices ?? [])], now);
}

/**
 * The number an inbox badge shows: what waits on the person, read or not, so
 * opening the Inbox never lowers it. Unread updates never add to it; they show
 * as a dot (see `inboxHasUpdates`). One definition for the web rail, the
 * desktop Dock, the phone's tab bar and its app icon.
 */
export function inboxBadgeCount(attention: InboxAttention): number {
  return attention.needsYou;
}

/** Whether the inbox shows its dot: there are unread updates (notes, replies, notices). */
export function inboxHasUpdates(attention: InboxAttention): boolean {
  return attention.updates > 0;
}

/**
 * The newest unread note an agent called time-sensitive, or null. Where updates
 * stand behind one row, this one shows its title there: it can't wait for the
 * person to look through them.
 */
export function inboxUrgentNote<
  Entry extends AttentionEntry & { urgency?: string | undefined; createdAt: string },
>(entries: Iterable<Entry>, now: number = Date.now()): Entry | null {
  let newest: Entry | null = null;
  for (const entry of entries) {
    if (entry.kind !== "notification" || entry.urgency !== "time_sensitive") continue;
    if (!entry.unread || (entry.needsYou ?? inboxEntryNeedsYou(entry))) continue;
    if (entry.snoozedUntil !== null && Date.parse(entry.snoozedUntil) > now) continue;
    if (!newest || Date.parse(entry.createdAt) > Date.parse(newest.createdAt)) newest = entry;
  }
  return newest;
}

// What the person's inbox asks of them, counted one way everywhere: the API's
// `attention`, the web rail, the desktop Dock and the phone's badge all read
// these functions over the same open items, so no two surfaces disagree.
import { CONNECTION_CARD_NOTICE_PREFIX } from "./connection-card-notice";

/** Kinds that wait on the person. */
const NEEDS_YOU_KINDS: ReadonlySet<string> = new Set(["question", "approval", "goal_paused"]);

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
  return (
    NEEDS_YOU_KINDS.has(entry.kind) ||
    (entry.kind === "notification" && entry.sourceKey.startsWith(CONNECTION_CARD_NOTICE_PREFIX))
  );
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
 * What a listed inbox asks of the person: its items and notices, and its
 * unread billing notices as updates. The API's `attention` is this over the
 * response it sends, and every app counts its copy the same way, so a count
 * read from the server and one kept after a local change agree.
 */
export function inboxResponseAttention(
  inbox: {
    items: Iterable<AttentionEntry>;
    notices?: Iterable<AttentionEntry> | undefined;
    billingNotifications?: ReadonlyArray<{ read: boolean }> | undefined;
  },
  now: number = Date.now(),
): InboxAttention {
  const attention = inboxAttention([...inbox.items, ...(inbox.notices ?? [])], now);
  const billing = (inbox.billingNotifications ?? []).filter((notice) => !notice.read).length;
  return { needsYou: attention.needsYou, updates: attention.updates + billing };
}

/**
 * The number an inbox badge shows: everything that waits on the person plus
 * unread updates. One definition for the web rail, the desktop Dock and the phone.
 */
export function inboxBadgeCount(attention: InboxAttention): number {
  return attention.needsYou + attention.updates;
}

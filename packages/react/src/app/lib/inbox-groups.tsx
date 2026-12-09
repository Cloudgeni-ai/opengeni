// Repeated notes are one row: a schedule that reports every day, or a chat
// that posts note after note, shows its newest note with how many there are.
// Counts are untouched: the rail still counts items, not rows.
import {
  AUTOMATIC_SESSION_TITLE_FALLBACK,
  CONNECTION_CARD_NOTICE_PREFIX,
} from "@opengeni/contracts";
import type { InboxEntry } from "@opengeni/sdk";

/** Open notes that read as one: the newest first, then the earlier ones. */
export type InboxNoteGroup = {
  key: string;
  latest: InboxEntry;
  /** Every note of the row, newest first; `latest` is the first. */
  notes: InboxEntry[];
};

/**
 * Which row a note joins. Notes from the same chat as the person sees it (the
 * same title in the same workspace, from the same sender, as urgent as each
 * other) are one row. Each run of a schedule that starts a new chat per run
 * carries the schedule's name, so its runs join too. An untitled chat only
 * joins its own notes, and so does one still called "New conversation": that
 * placeholder names no chat in particular. Questions, approvals, paused goals,
 * replies, notices and connection cards stay on their own: each asks or says
 * something else.
 */
export function inboxNoteGroupKey(item: InboxEntry): string {
  if (
    item.kind !== "notification" ||
    item.sessionId === null ||
    item.sourceKey.startsWith(CONNECTION_CARD_NOTICE_PREFIX)
  ) {
    return `item:${item.id}`;
  }
  const title = item.sessionTitle?.trim();
  const chat =
    title && title !== AUTOMATIC_SESSION_TITLE_FALLBACK
      ? `title:${title}`
      : `session:${item.sessionId}`;
  return [
    "notes",
    item.workspaceId,
    item.sender?.subjectId ?? "",
    item.urgency,
    item.sessionAvailable === false ? "private" : "open",
    chat,
  ].join("\u0000");
}

/**
 * Newest posted first. Not `updatedAt`: snoozing, unsnoozing and reading touch
 * every note of a row, and must not change which one stands for it.
 */
function newestPostedFirst(a: InboxEntry, b: InboxEntry): number {
  return b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
}

/**
 * `items` as rows; a row of one note is a group of one. Rows keep the list's
 * order: each stands where its first note in `items` does. `apart` keeps
 * notes that would join apart, for example snoozed notes that return at
 * different times.
 */
export function groupInboxNotes(
  items: readonly InboxEntry[],
  options: { apart?: (item: InboxEntry) => string } = {},
): InboxNoteGroup[] {
  const groups = new Map<string, InboxEntry[]>();
  for (const item of items) {
    const base = inboxNoteGroupKey(item);
    const key = options.apart ? `${base}\u0000${options.apart(item)}` : base;
    const notes = groups.get(key);
    if (notes) notes.push(item);
    else groups.set(key, [item]);
  }
  return [...groups].map(([key, notes]) => {
    notes.sort(newestPostedFirst);
    return { key, latest: notes[0]!, notes };
  });
}

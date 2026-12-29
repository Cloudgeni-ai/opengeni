import type { TimelineItem } from "./types";

/*
 * Rows a client draws for a message the person just sent here, before the
 * chat's history holds it. A timeline that opens with one has no loaded
 * history to settle at its tip first, so it shows in its first frame.
 */

/** The new chat's first message while the chat page takes over from the create. */
export const ACCEPTED_CREATE_MESSAGE_ID = "c";
/** A prompt the host sent while its session is still being created or loaded. */
export const PENDING_PROMPT_MESSAGE_ID = "pending-prompt-message";
/** The first message the new-chat page shows while it creates the chat. */
export const PENDING_FIRST_MESSAGE_ID = "pending-first-message";
/** A message the composer is still sending, keyed by its client event id. */
export const OPTIMISTIC_MESSAGE_ID_PREFIX = "optimistic:";

export function isOwnSendItem(item: TimelineItem | undefined): boolean {
  return (
    item?.kind === "user-message" &&
    (item.id === ACCEPTED_CREATE_MESSAGE_ID ||
      item.id === PENDING_PROMPT_MESSAGE_ID ||
      item.id === PENDING_FIRST_MESSAGE_ID ||
      item.id.startsWith(OPTIMISTIC_MESSAGE_ID_PREFIX))
  );
}

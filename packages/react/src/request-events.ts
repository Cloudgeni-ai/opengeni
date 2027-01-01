// The events a chat's open questions and approvals are rebuilt from, for a
// reader that isn't on that chat's page.
import type { SessionEventType } from "@opengeni/sdk";

/**
 * Every event that opens or closes a question or an approval. A chat's newest
 * page of these is enough to rebuild what it waits on, exactly as its own page
 * projects it from the full log.
 */
export const OPEN_REQUEST_EVENT_TYPES: SessionEventType[] = [
  "session.humanInput.requested",
  "user.humanInputResponse",
  "session.requiresAction",
  "session.approval.waiting",
  "session.approval.withdrawn",
  "user.approvalDecision",
  "turn.completed",
  "turn.failed",
  "turn.cancelled",
  "turn.superseded",
];

/** Newest request events read per waiting chat. */
export const OPEN_REQUEST_EVENT_LIMIT = 20;

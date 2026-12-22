import type { BillingCreditNotification } from "@opengeni/contracts/billing-credit-notifications";

/**
 * How many things in a workspace need the reading person, each counting only
 * what they may fix: `connections` whose sign-in stopped working (their own,
 * plus shared ones when they manage connections), and `automations` they can
 * act on that paused themselves, were flagged for failing, or whose newest run
 * failed. Tolerate new keys.
 */
export type WorkspaceAttentionCounts = {
  connections: number;
  automations: number;
};

// --- Inbox ---------------------------------------------------------------------------------------

/** Why an inbox item waits on the person. */
export type InboxItemKind = "question" | "approval" | "goal_paused" | "notification" | "reply";

/**
 * One thing that waits on the person: a question, an approval, a goal the agent
 * paused on them, or an agent's notification. It leaves the inbox when it is
 * answered, resolved, withdrawn or dismissed; it stays in the session's timeline.
 */
export type InboxItem = {
  id: string;
  workspaceId: string;
  sessionId: string;
  sessionTitle: string | null;
  kind: InboxItemKind;
  /** The question or approval id, or the notification key. */
  sourceKey: string;
  title: string;
  /** A notification's subtitle; empty otherwise. */
  subtitle: string;
  /** Plain text, or for a notification its message (paragraphs, "- " bullets, **bold**, `code`, links). */
  body: string;
  /** A notification's label/value facts (at most four); empty otherwise. */
  facts: InboxItemFact[];
  /** A notification's link outside the session, or null. */
  link: InboxItemLink | null;
  /**
   * The session event that opened or last updated the item: open the session
   * at this point. Null for items from before this was recorded.
   */
  eventSequence: number | null;
  /** One-tap answers for a single short choice question; empty otherwise. */
  choices: InboxItemChoice[];
  /**
   * An approval whose tool's MCP server asks the person a question in the
   * middle of the call: the title is then the server's question. A `confirm`
   * is answered with Allow or Deny (send `elicitationRound: round` with the
   * approval); a `form` is answered in the session, where the approval card
   * shows its fields. Null or absent otherwise.
   */
  serverQuestion?: InboxItemServerQuestion | null;
  urgency: "normal" | "time_sensitive";
  status: "open" | "resolved" | "withdrawn" | "dismissed";
  /** True while the person has not seen the item's current content. */
  unread: boolean;
  snoozedUntil: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  /** Another workspace member whose agent sent this notification; null for the person's own. */
  sender?: InboxItemSender | null;
  /**
   * Whether the person can open the session the item came from. False for
   * another member's private session: show no session link then.
   */
  sessionAvailable?: boolean;
  /**
   * Whether the item waits on the person: a question, an approval, a paused
   * goal, or a connection card the agent waits on. Absent from older servers;
   * `inboxEntryNeedsYou(item)` gives the same answer.
   */
  needsYou?: boolean;
  /**
   * For a note from a schedule: the notes it replaced. Each run's note
   * replaces the previous runs' (only the current one stays open, counts and
   * alerts the phone); the earlier ones stay in their chats and are listed
   * here. Null or absent otherwise.
   */
  thread?: InboxItemThread | null;
};

/** The earlier notes a schedule's current note replaced, newest first (at most 20). */
export type InboxItemThread = {
  /** The schedule the notes come from, as `schedule:<task id>`. */
  key: string;
  /**
   * How many notes the thread replaced in all, up to 1000 (1000 means 1000
   * or more). Every open note of the thread carries the same total: count
   * it once per thread.
   */
  earlierCount: number;
  earlier: Array<{
    id: string;
    title: string;
    subtitle: string;
    sessionId: string | null;
    eventSequence: number | null;
    createdAt: string;
  }>;
};

/** The member an agent notified the person for. */
export type InboxItemSender = { subjectId: string; label: string };

/** A short label and value an agent attached to a notification. */
export type InboxItemFact = { label: string; value: string };

/** A place outside the session an agent's notification points to. */
export type InboxItemLink = { url: string; label: string };

/**
 * A notice about something other than a chat, such as a subscription account
 * that needs signing in again: shaped like a notification item, with no
 * session and always a link (an address in the web app). Mark it seen or
 * dismiss it like an item.
 */
export type InboxNotice = Omit<InboxItem, "sessionId" | "kind" | "link"> & {
  sessionId: null;
  kind: "notification";
  link: InboxItemLink;
};

/** An item from a chat, or a notice about something else. */
export type InboxEntry = InboxItem | InboxNotice;

/** An option of the question behind an inbox item, answerable in one tap. */
export type InboxItemChoice = { id: string; label: string };

/**
 * The MCP server asking about an approval in the inbox, how the person
 * answers (`confirm` has nothing to fill in, `form` has fields) and which of
 * the call's questions it is: send `round` back as `elicitationRound`.
 */
export type InboxItemServerQuestion = {
  server: string;
  kind: "confirm" | "form";
  round: number;
};

export type ListInboxResponse = {
  items: InboxItem[];
  /**
   * Open notices about something other than a chat, newest first. Not
   * counted in `needsYouCount` or `unreadCount`.
   */
  notices?: InboxNotice[];
  /** Organization billing notices for the recipient; not workspace inbox items. */
  billingNotifications?: BillingCreditNotification[];
  /** Open, unsnoozed items that need the person (questions, approvals, paused goals). */
  needsYouCount: number;
  /** Open, unsnoozed, unread items of any kind. */
  unreadCount: number;
  /**
   * What the open, unsnoozed items and notices ask of the person, counted by
   * `inboxAttention`: `needsYou` waits on them (read or not), `updates` are
   * unread notes, replies and notices. Billing notices are not counted.
   * Absent from older servers.
   */
  attention?: { needsYou: number; updates: number };
};

/** The person's own attention on an item; answering happens in the session. */
export type UpdateInboxItemInput = {
  seen?: true;
  /** ISO time to hide the item until, or null to unsnooze. */
  snoozedUntil?: string | null;
  dismissed?: true;
};

/**
 * What agents may do in the person's inbox: tidy notifications (from their own
 * sessions, or any agent's), or `full_access` to see every open item and
 * snooze or dismiss it. Agents never answer or approve for the person.
 */
export type InboxTidyPolicy = "own_sessions" | "any_agent" | "full_access";

export type InboxSettings = {
  tidyPolicy: InboxTidyPolicy;
  /**
   * Goals an agent paused in the person's own sessions reach the inbox. Off by
   * default. Always present in responses; leave it out of an update to keep it.
   */
  pausedGoals?: boolean;
  /**
   * Keep each session's latest reply in the inbox until the person clears it.
   * Off by default. Always present in responses; leave it out to keep it.
   */
  replies?: boolean;
  /**
   * Alert the phone for the agent's questions and approvals as time-sensitive,
   * so they break through Focus on iPhone. Off by default. Always present in
   * responses; leave it out to keep it.
   */
  timeSensitiveNeedsYou?: boolean;
};

/**
 * The signed-in person's mute on one session. Muted replies neither reach the
 * inbox nor alert the phone; the agent's notifications, questions and
 * approvals still do. `scope` is "schedule" when the session is a run of a
 * schedule that starts a new session per run: the mute then covers every run
 * of that schedule. Older servers omit it.
 */
export type SessionInboxMute = {
  repliesMuted: boolean;
  scope?: "session" | "schedule";
};

/**
 * Whether other members' agents may notify the signed-in person in one
 * workspace. Each person decides for themselves; off by default.
 */
export type MemberNotificationsSetting = {
  allowOthers: boolean;
};

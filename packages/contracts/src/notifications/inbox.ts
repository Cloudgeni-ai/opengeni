import { z } from "zod";
import * as primitives from "../primitives";
import { BillingCreditNotification } from "../billing-credit-notifications";
import { defineSchema } from "../define-schema";
import { NotificationUrgency } from "./notifications";

/** Why an item waits on the person. */
export const InboxItemKind = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    /** The agent asked a question. */
    "question",
    /** A tool call waits for approval. */
    "approval",
    /** The session's goal is paused until the person acts. */
    "goal_paused",
    /** An agent chose to notify the person. */
    "notification",
    /** A session's latest finished reply, for people who keep replies in their inbox. */
    "reply",
  ]),
);

export type InboxItemKind = z.infer<typeof InboxItemKind>;

/** Kinds that wait on the person: they lead the inbox and count toward "needs you". */
export const INBOX_NEEDS_YOU_KINDS = ["question", "approval", "goal_paused"] as const;

export const InboxItemStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["open", "resolved", "withdrawn", "dismissed"]),
);

export type InboxItemStatus = z.infer<typeof InboxItemStatus>;

/**
 * The earlier notes a schedule's current note replaced: how many, and the
 * newest of them (at most 20), each still in the chat it was posted in.
 */
export const InboxItemThread = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** The schedule the notes come from, as `schedule:<task id>`. */
    key: primitives.string,
    /**
     * How many notes the thread replaced in all, up to 1000 (1000 means 1000
     * or more). Every open note of the thread carries the same total: count
     * it once per thread.
     */
    earlierCount: primitives.nonnegativeInteger,
    earlier: z
      .array(
        z.object({
          id: primitives.uuid,
          title: primitives.string,
          subtitle: primitives.string.default(""),
          sessionId: primitives.uuid.nullable(),
          eventSequence: z.number().int().positive().nullable(),
          createdAt: primitives.string,
        }),
      )
      .max(20),
  }),
);

export type InboxItemThread = z.infer<typeof InboxItemThread>;

export const InboxItem = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    workspaceId: primitives.uuid,
    sessionId: primitives.uuid,
    sessionTitle: primitives.nullableString,
    kind: InboxItemKind,
    /** The question or approval id, or the notification key. */
    sourceKey: primitives.string,
    title: primitives.string,
    /** A notification's subtitle; empty otherwise. */
    subtitle: primitives.string.default(""),
    /**
     * Plain text: for an approval, where it runs (the integration, and the
     * account when there are several); for a notification, its message
     * (paragraphs, "- " bullets, **bold**, `code`, links).
     */
    body: primitives.string,
    /** A notification's label/value facts; empty otherwise. */
    facts: z
      .array(z.object({ label: primitives.string, value: primitives.string }))
      .max(4)
      .default([]),
    /** A notification's link outside the session, or null. */
    link: z.object({ url: primitives.string, label: primitives.string }).nullable().default(null),
    /**
     * The session event that opened or last updated the item, so opening it can
     * land on that point in the session's timeline. Null for older items.
     */
    eventSequence: z.number().int().positive().nullable().optional(),
    /** One-tap answers for a single short choice question; empty otherwise. */
    choices: z.array(z.object({ id: primitives.string, label: primitives.string })).max(4),
    /**
     * An approval whose tool's MCP server asks the person a question in the
     * middle of the call: which server asks, how the person answers and which
     * of the call's questions it is (`round`, sent back as
     * `elicitationRound`). The item's title is then the server's question. A
     * `confirm` is one question with nothing to fill in, shown whole by the
     * title, so it can be allowed from the item; anything else is a `form`,
     * answered in the session. Null otherwise.
     */
    serverQuestion: z
      .object({
        server: primitives.string,
        kind: z.enum(["confirm", "form"]),
        round: z.number().int().positive(),
      })
      .nullable()
      .default(null),
    urgency: NotificationUrgency,
    status: InboxItemStatus,
    /** True while the person has not seen the item's current content. */
    unread: primitives.boolean,
    snoozedUntil: primitives.nullableString,
    createdAt: primitives.string,
    updatedAt: primitives.string,
    resolvedAt: primitives.nullableString,
    /** Another member whose agent sent this notification; null for the person's own. */
    sender: z
      .object({ subjectId: primitives.string, label: primitives.string })
      .nullable()
      .default(null),
    /**
     * Whether the person can open the session the item came from. False for
     * another member's private session: the item then shows no session link.
     */
    sessionAvailable: primitives.boolean.default(true),
    /**
     * Whether the item waits on the person: a question, an approval, a paused
     * goal, or a connection card the agent waits on. Absent from older servers;
     * `inboxEntryNeedsYou` gives the same answer from the item.
     */
    needsYou: primitives.boolean.optional(),
    /**
     * For a note from a schedule: the notes it replaced. Each run's note
     * replaces the previous runs' (only the current one stays open, counts
     * and alerts the phone); the earlier ones stay in their chats and are
     * listed here. Null or absent otherwise.
     */
    thread: InboxItemThread.nullable().optional(),
  }),
);

export type InboxItem = z.infer<typeof InboxItem>;

/**
 * A notice about something other than a chat, such as a subscription account
 * that needs signing in again: shaped like a notification item, with no
 * session and always a link (an address in the web app). It is marked seen or
 * dismissed like an item.
 */
export const InboxNotice = /* @__PURE__ */ defineSchema(() =>
  InboxItem.extend({
    sessionId: z.null(),
    kind: z.literal("notification"),
    link: z.object({ url: primitives.string, label: primitives.string }),
    sessionAvailable: z.literal(false).default(false),
  }),
);

export type InboxNotice = z.infer<typeof InboxNotice>;

export const ListInboxResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    items: z.array(InboxItem),
    /**
     * Open notices about something other than a chat, newest first. Not
     * counted in `needsYouCount` or `unreadCount`.
     */
    notices: z.array(InboxNotice).optional(),
    /** Organization billing notices are not chat items or workspace events. */
    billingNotifications: z.array(BillingCreditNotification).optional(),
    /** Open items that need the person (questions, approvals, paused goals). */
    needsYouCount: primitives.nonnegativeInteger,
    /** Open, unread, unsnoozed items of any kind. */
    unreadCount: primitives.nonnegativeInteger,
    /**
     * What the listed inbox asks of the person, counted by
     * `inboxResponseAttention`: `needsYou` waits on them (read or not),
     * `updates` are unread notes, replies and notices; awake (unsnoozed)
     * only. Billing notices are not counted. Absent from older servers.
     */
    attention: z
      .object({
        needsYou: primitives.nonnegativeInteger,
        updates: primitives.nonnegativeInteger,
      })
      .optional(),
  }),
);

export type ListInboxResponse = z.infer<typeof ListInboxResponse>;

/** The person's own attention on an item. Answering happens in the session. */
export const UpdateInboxItemRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      seen: z.literal(true).optional(),
      /** ISO time to hide the item until, or null to unsnooze. */
      snoozedUntil: primitives.string.datetime({ offset: true }).nullable().optional(),
      dismissed: z.literal(true).optional(),
    })
    .strict()
    .refine(
      (value) =>
        value.seen !== undefined ||
        value.snoozedUntil !== undefined ||
        value.dismissed !== undefined,
      { message: "seen, snoozedUntil or dismissed is required" },
    ),
);

export type UpdateInboxItemRequest = z.infer<typeof UpdateInboxItemRequest>;

/**
 * What agents may do in the person's inbox. Agents never answer or approve on
 * the person's behalf, whatever this says.
 */
export const InboxTidyPolicy = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    /** Notifications: the session that posted one, and the sessions above it. */
    "own_sessions",
    /** Notifications: any agent acting for the person. */
    "any_agent",
    /**
     * Any agent acting for the person sees every open item (questions,
     * approvals, paused goals, replies and notifications) and may snooze,
     * unsnooze or dismiss it.
     */
    "full_access",
  ]),
);

export type InboxTidyPolicy = z.infer<typeof InboxTidyPolicy>;

export const InboxSettings = /* @__PURE__ */ defineSchema(() =>
  z.object({
    tidyPolicy: InboxTidyPolicy,
    /**
     * Show goals an agent paused in the person's own sessions. Off by default.
     * Always present in responses; a request that leaves it out keeps it as is.
     */
    pausedGoals: primitives.optionalBoolean,
    /**
     * Keep each session's latest reply in the inbox until the person clears it.
     * Off by default. Always present in responses; leave it out to keep it.
     */
    replies: primitives.optionalBoolean,
    /**
     * Alert the phone for the agent's questions and approvals as time-sensitive,
     * so they break through Focus on iPhone. Off by default. Always present in
     * responses; leave it out to keep it.
     */
    timeSensitiveNeedsYou: primitives.optionalBoolean,
  }),
);

export type InboxSettings = z.infer<typeof InboxSettings>;

/**
 * Whether other members' agents may notify this person in one workspace.
 * Each person decides for themselves; off by default.
 */
export const MemberNotificationsSetting = /* @__PURE__ */ defineSchema(() =>
  z.object({ allowOthers: primitives.boolean }).strict(),
);

export type MemberNotificationsSetting = z.infer<typeof MemberNotificationsSetting>;

/** The fixed subject of a local install's one built-in human (`productAccessMode` local). */
export const LOCAL_HUMAN_SUBJECT_ID = "dev";

type InboxAccessContextShape = {
  mode?: string | undefined;
  subjectId: string;
  credential?: unknown;
  workspaceGrants?:
    | ReadonlyArray<{
        principalKind?: string | undefined;
        metadata?: { delegated?: unknown } | null | undefined;
        serviceInitiator?: unknown;
      }>
    | undefined;
};

/**
 * Who has an inbox: a signed-in person (`user:`), a product's external user
 * (`external_user:`, signed in to the product, which relays as them), or the
 * one human of a local install. API keys, services, configured or development
 * subjects and agents act through sessions and have none. This is the shape
 * the web uses to show the Inbox; the API also checks verified managed-human,
 * external-actor or local-bootstrap provenance (see `inboxSubjectForContext`
 * in `@opengeni/core`).
 */
export function accessContextHasInbox(
  context: InboxAccessContextShape | null | undefined,
): boolean {
  if (!context || context.credential) return false;
  if (context.subjectId.startsWith("user:") || context.subjectId.startsWith("external_user:"))
    return true;
  const grants = context.workspaceGrants ?? [];
  return (
    context.mode === "local" &&
    context.subjectId === LOCAL_HUMAN_SUBJECT_ID &&
    grants.length > 0 &&
    grants.every(
      (grant) =>
        grant.principalKind === "human_session" &&
        grant.metadata?.delegated !== true &&
        !grant.serviceInitiator,
    )
  );
}

/**
 * The signed-in person's mute on one session. Muted replies neither reach the
 * inbox nor alert the phone; the agent's notifications, questions and
 * approvals still do. `scope` is "schedule" when the session is a run of a
 * schedule that starts a new session per run: the mute then covers every run
 * of that schedule. Older servers omit it.
 */
export const SessionInboxMute = /* @__PURE__ */ defineSchema(() =>
  z.object({
    repliesMuted: primitives.boolean,
    scope: z.enum(["session", "schedule"]).optional(),
  }),
);

export type SessionInboxMute = z.infer<typeof SessionInboxMute>;

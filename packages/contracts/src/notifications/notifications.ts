import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { NotificationOrigin } from "../notification-origin-schema";
import { NOTIFICATION_SUBTITLE_MAX_CHARS } from "./limits";

/* ----------------------------------------------------------------------------
   Notifications and the inbox

   An agent notifies the person who owns its session (notify_user). The
   notification is a session event, so it stays in the session's timeline and
   reaches webhook subscribers; it also opens an item in that person's inbox,
   next to the questions and approvals that wait on them. The inbox is a
   to-do surface: an item leaves when it is answered, resolved, withdrawn or
   dismissed, never because time passed.
   -------------------------------------------------------------------------- */

export const NOTIFICATION_KEY_MAX_CHARS = 120;

export const NOTIFICATION_TITLE_MAX_CHARS = 80;

export { NOTIFICATION_SUBTITLE_MAX_CHARS };

/** The message: short paragraphs and "- " bullets, with **bold**, `code` and [links](https://…). */
export const NOTIFICATION_BODY_MAX_CHARS = 1000;

export const NOTIFICATION_FACTS_MAX = 4;

export const NOTIFICATION_FACT_LABEL_MAX_CHARS = 24;

export const NOTIFICATION_FACT_VALUE_MAX_CHARS = 80;

export const NOTIFICATION_LINK_LABEL_MAX_CHARS = 40;

/** A stable key: posting the same key again updates the item in place. */
export const NotificationKey = /* @__PURE__ */ defineSchema(() =>
  primitives.string
    .trim()
    .min(1)
    .max(NOTIFICATION_KEY_MAX_CHARS)
    .regex(/^[A-Za-z0-9._:-]+$/u, "letters, digits and . _ : - only"),
);

/** Time-sensitive breaks through Focus on the phone; use it only for what cannot wait. */
export const NotificationUrgency = /* @__PURE__ */ defineSchema(() =>
  z.enum(["normal", "time_sensitive"]),
);

export type NotificationUrgency = z.infer<typeof NotificationUrgency>;

/** A short label and value shown as a compact list under the message, e.g. "Tests" / "412 passed". */
export const NotificationFact = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      label: primitives.string.trim().min(1).max(NOTIFICATION_FACT_LABEL_MAX_CHARS),
      value: primitives.string.trim().min(1).max(NOTIFICATION_FACT_VALUE_MAX_CHARS),
    })
    .strict(),
);

export type NotificationFact = z.infer<typeof NotificationFact>;

/** One place outside the session the notification points to, such as a pull request. */
export const NotificationLink = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      url: primitives.string
        .trim()
        .url()
        .max(2000)
        .refine((value) => /^https:\/\//iu.test(value), "Use an https link"),
      label: primitives.string.trim().min(1).max(NOTIFICATION_LINK_LABEL_MAX_CHARS),
    })
    .strict(),
);

export type NotificationLink = z.infer<typeof NotificationLink>;

/** Why a posted notification reached no one in Opengeni. */
export const NotificationUndeliveredReason = /* @__PURE__ */ defineSchema(() =>
  z.enum(["no_human_recipient"]),
);

export type NotificationUndeliveredReason = z.infer<typeof NotificationUndeliveredReason>;

export const SessionNotificationPostedPayload = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      key: NotificationKey,
      title: primitives.string.trim().min(1).max(NOTIFICATION_TITLE_MAX_CHARS),
      subtitle: primitives.string.trim().max(NOTIFICATION_SUBTITLE_MAX_CHARS).optional(),
      body: primitives.string.trim().max(NOTIFICATION_BODY_MAX_CHARS).default(""),
      facts: z.array(NotificationFact).max(NOTIFICATION_FACTS_MAX).optional(),
      link: NotificationLink.optional(),
      urgency: NotificationUrgency.default("normal"),
      /** True when this post replaced an earlier one with the same key (no new alert). */
      replaced: primitives.boolean.default(false),
      /**
       * Another member of the workspace to notify instead of the person the
       * session works for. They must allow other members' agents to notify them.
       */
      recipientSubjectId: z.string().min(1).max(300).optional(),
      /** Who it comes from (the person the session works for), shown to that member. */
      sender: z
        .object({ subjectId: z.string().min(1).max(300), label: z.string().min(1).max(200) })
        .strict()
        .optional(),
      /**
       * Set when Opengeni notified nobody: the session works for no person (an
       * API key or service started it). Absent when a person was notified.
       */
      undeliveredReason: NotificationUndeliveredReason.optional(),
      /**
       * Who wrote it: an agent with its notify tool, or Opengeni itself about
       * its own workings (with a stable type and the facts its text was built
       * from). Absent only from servers that predate it.
       */
      origin: NotificationOrigin.optional(),
    })
    .strict(),
);

export type SessionNotificationPostedPayload = z.infer<typeof SessionNotificationPostedPayload>;

export const SessionNotificationWithdrawnPayload = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      key: NotificationKey,
      /** The session that withdrew it, when another session tidied the inbox. */
      bySessionId: primitives.optionalUuid,
      /** Withdraw only this member's copy; without it every copy of the key goes. */
      recipientSubjectId: z.string().min(1).max(300).optional(),
      /**
       * The origin of the notification withdrawn (see the posted payload),
       * whoever withdrew it. Absent only from servers that predate it.
       */
      origin: NotificationOrigin.optional(),
    })
    .strict(),
);

export type SessionNotificationWithdrawnPayload = z.infer<
  typeof SessionNotificationWithdrawnPayload
>;

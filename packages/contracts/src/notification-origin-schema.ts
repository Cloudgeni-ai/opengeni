import { z } from "zod";
import { defineSchema } from "./define-schema";
import {
  NOTIFICATION_ORIGIN_FACT_KEY_MAX_CHARS,
  NOTIFICATION_ORIGIN_FACT_VALUE_MAX_CHARS,
  NOTIFICATION_ORIGIN_FACTS_MAX,
  NOTIFICATION_ORIGIN_TYPE_MAX_CHARS,
} from "./notification-origin";

/**
 * The wire schema for a notification's origin. It lives apart from
 * `./notification-origin`, whose types and helpers stay free of the schema
 * runtime so browser and React Native session code can import them.
 */
export const NotificationOriginFactValue = /* @__PURE__ */ defineSchema(() =>
  z.union([
    z.string().max(NOTIFICATION_ORIGIN_FACT_VALUE_MAX_CHARS),
    z.number().finite(),
    z.boolean(),
    z.null(),
  ]),
);
export type NotificationOriginFactValue = z.infer<typeof NotificationOriginFactValue>;

export const NotificationOrigin = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("agent") }).strict(),
    z
      .object({
        kind: z.literal("platform"),
        type: z
          .string()
          .regex(/^[a-z][a-z0-9_]*$/u, "a snake_case type")
          .max(NOTIFICATION_ORIGIN_TYPE_MAX_CHARS),
        facts: z
          .record(
            z
              .string()
              .regex(/^[A-Za-z][A-Za-z0-9]*$/u, "a camelCase fact name")
              .max(NOTIFICATION_ORIGIN_FACT_KEY_MAX_CHARS),
            NotificationOriginFactValue,
          )
          .refine((facts) => Object.keys(facts).length <= NOTIFICATION_ORIGIN_FACTS_MAX, {
            message: `at most ${NOTIFICATION_ORIGIN_FACTS_MAX} facts`,
          }),
      })
      .strict(),
  ]),
);
export type NotificationOrigin = z.infer<typeof NotificationOrigin>;
/** An agent's own notification, written with its notify tool. */
export type AgentNotificationOrigin = Extract<NotificationOrigin, { kind: "agent" }>;
/** A notification Opengeni wrote about its own workings. */
export type PlatformNotificationOrigin = Extract<NotificationOrigin, { kind: "platform" }>;

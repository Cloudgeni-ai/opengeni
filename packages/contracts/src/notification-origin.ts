import { z } from "zod";
import { defineSchema } from "./define-schema";

/**
 * Who wrote a session notification (`session.notification.posted` and
 * `session.notification.withdrawn`).
 *
 * - `{ kind: "agent" }`: an agent wrote it with its notify tool. Its title and
 *   message are the agent's own words, meant for the person.
 * - `{ kind: "platform", type, facts }`: Opengeni wrote it about its own
 *   workings (a chat waiting for capacity, a connection to make, an automation
 *   or schedule that is blocked, a missed call). Its title and message are
 *   English text Opengeni built from `facts`, so a host that relays
 *   notifications in its own words can word it itself, or leave it out.
 *
 * The origin is recorded by the code that writes the notification, never
 * inferred from its key, so an agent cannot make its notice look like one of
 * Opengeni's by choosing a key. A withdrawal carries the origin of the
 * notification it withdraws, whoever withdrew it.
 *
 * `type` is one of {@link NOTIFICATION_PLATFORM_ORIGIN_TYPES}; the list is
 * stable, and types are only ever added to it. A host must treat a platform
 * type it does not know (one added after the host was built) as not relayable
 * as-is: suppress it or show a generic notice of its own. `facts` holds the
 * values the English text was built from, per
 * {@link NotificationPlatformOriginFacts}; a host must tolerate a missing
 * fact. Notifications stored before origins were recorded carry an origin
 * filled in from their key, whose facts hold only the identifiers the key
 * contains. A notification without `origin` comes from a server that predates
 * it.
 */

/** Every platform notification type, in the order they were introduced. */
export const NOTIFICATION_PLATFORM_ORIGIN_TYPES = [
  /** A top-level chat's turn waits long for model capacity or credits. */
  "capacity_wait",
  /** The agent waits on a connection card: connect, reconnect or allow more access. */
  "connection_card",
  /** A connection stopped accepting its saved sign-in and must be reconnected. */
  "connection_reconnect",
  /** An automation reached its runs-per-hour limit and holds new events back. */
  "automation_throttle",
  /** An automation skipped events that came from a chain of other automations. */
  "automation_chain_limit",
  /** An automation skipped events only its owner may see, in a shared chat. */
  "automation_owner_only",
  /** An automation's trigger stopped receiving events. */
  "automation_trigger",
  /** A schedule's runs keep failing or being skipped. */
  "schedule_blocked",
  /** A schedule paused itself because its runs cannot succeed. */
  "schedule_paused",
  /** Nobody answered an agent's call. */
  "missed_call",
] as const;

export type NotificationPlatformOriginType = (typeof NOTIFICATION_PLATFORM_ORIGIN_TYPES)[number];

/**
 * The facts each platform notification carries. Times are ISO 8601 UTC,
 * `taskName` and labels are display text as people named them, and reason
 * codes are stable snake_case identifiers (new codes may appear).
 */
export type NotificationPlatformOriginFacts = {
  capacity_wait: {
    /** The waiting turn. */
    turnId: string;
    /** `codex`, `claude`, `xai`, `antigravity`, `api_key`, ... */
    provider: string;
    /** Why it waits, e.g. `no_eligible_capacity`, `codex_rate_limited`, `api_key_credits_exhausted`. */
    reason: string;
    /** When capacity is expected back; null when unknown. */
    resetsAt: string | null;
    /** True when only a person can end the wait (sign in again, add credits). */
    actionRequired: boolean;
    /** The chat is pinned to one account, so switching models does not help. */
    pinnedAccount: boolean;
    /** The one account the wait is about, when it is about one. */
    accountLabel?: string | undefined;
    accountPersonal?: boolean | undefined;
  };
  connection_card: {
    /** What the person is asked to do. */
    action: "connect" | "reconnect" | "grant_access";
    /** The service as people know it, e.g. `Gmail`. */
    service: string;
    providerDomain: string;
    /** e.g. `missing_connection`, `expired`, `insufficient_scope`, `refresh_failed`; null when none. */
    reason: string | null;
    connectionId?: string | undefined;
    capabilityId?: string | undefined;
    /** The tool call that needed it. */
    toolName?: string | undefined;
  };
  connection_reconnect: {
    service: string;
    providerDomain: string;
    connectionId: string;
    /** The account, only where the chat may name it. */
    accountLabel?: string | undefined;
  };
  automation_throttle: {
    taskId: string;
    taskName: string;
    maxRunsPerHour: number;
    /** When held-back events run next. */
    resumesAt: string;
  };
  automation_chain_limit: {
    taskId: string;
    taskName: string;
    limitedEvents: number;
    maxChainDepth: number;
  };
  automation_owner_only: {
    taskId: string;
    taskName: string;
    withheldEvents: number;
  };
  automation_trigger: {
    taskId: string;
    taskName: string;
    /** e.g. `not_answering`, `unavailable`, `reconnect_required`; null when unknown. */
    reason: string | null;
  };
  schedule_blocked: {
    taskId: string;
    taskName: string;
    /** Why its runs fail or are skipped, e.g. `scheduled_session_not_idle`. */
    reason: string;
  };
  schedule_paused: {
    taskId: string;
    taskName: string;
    reason: string;
  };
  missed_call: {
    callId: string;
    /** Why the agent called, in the agent's words. */
    callReason: string;
    callerLabel: string | null;
  };
};

export const NOTIFICATION_ORIGIN_TYPE_MAX_CHARS = 64;
export const NOTIFICATION_ORIGIN_FACTS_MAX = 16;
export const NOTIFICATION_ORIGIN_FACT_KEY_MAX_CHARS = 64;
export const NOTIFICATION_ORIGIN_FACT_VALUE_MAX_CHARS = 1000;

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
export type AgentNotificationOrigin = Extract<NotificationOrigin, { kind: "agent" }>;
export type PlatformNotificationOrigin = Extract<NotificationOrigin, { kind: "platform" }>;

/** The origin of a notification an agent wrote with its notify tool. */
export function agentNotificationOrigin(): AgentNotificationOrigin {
  return { kind: "agent" };
}

/** The origin of a notification Opengeni writes itself. Absent optional facts are left out. */
export function platformNotificationOrigin<Type extends NotificationPlatformOriginType>(
  type: Type,
  facts: NotificationPlatformOriginFacts[Type],
): PlatformNotificationOrigin {
  const kept: Record<string, NotificationOriginFactValue> = {};
  for (const [name, value] of Object.entries(facts) as Array<[string, unknown]>) {
    if (value === undefined) continue;
    kept[name] =
      typeof value === "string"
        ? value.slice(0, NOTIFICATION_ORIGIN_FACT_VALUE_MAX_CHARS)
        : (value as NotificationOriginFactValue);
  }
  return { kind: "platform", type, facts: kept };
}

/**
 * Whether `type` is a platform notification type this version knows. A host
 * must not relay a platform notification of a type it does not know as-is.
 */
export function isKnownNotificationPlatformOriginType(
  type: string,
): type is NotificationPlatformOriginType {
  return (NOTIFICATION_PLATFORM_ORIGIN_TYPES as readonly string[]).includes(type);
}

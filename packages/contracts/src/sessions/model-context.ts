import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import type { SessionGoalSnapshot } from "../goals/goal-values";
import {
  MESSAGE_TIME_ZONE_MAX_CHARS,
  MESSAGE_TIME_ZONE_PATTERN,
  messageTimeZoneWallClock,
} from "../message-time-zone";
import { MESSAGE_DICTATIONS_MAX } from "../recording-media";
import { type TimelineAnnotation, renderTimelineAnnotationsForModel } from "./timeline-annotations";

export const MODEL_CONTEXT_LABEL = "[Application context attached to this user message]" as const;

export const SESSION_GOAL_CONTEXT_LABEL =
  "[Session goal frozen when this turn was accepted]" as const;

/**
 * Marks the user-role checkpoint item a context compaction writes in place of
 * the history it summarized. It is the agent's own summary of earlier work,
 * never words the person said.
 */
export const COMPACTION_SUMMARY_MARKER = "opengeni_context_summary" as const;

const MODEL_CONTEXT_WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

/**
 * Wall-clock time as the model sees it, for example
 * `Saturday 2026-09-26 07:51 UTC`. Minute precision gives the model the current
 * date and time without prompting sub-second answers. Callers pass a durable
 * timestamp (message acceptance, update creation or delivery), never the
 * inference-time clock, so persisted history renders once and replays exactly.
 */
export function formatModelContextTimestamp(value: Date | string): string {
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) {
    throw new RangeError("Model context timestamp is not a valid date");
  }
  const iso = date.toISOString();
  return `${MODEL_CONTEXT_WEEKDAYS[date.getUTCDay()]} ${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

const MAX_MESSAGE_SENDER_CHARS = 200;

/**
 * The IANA time zone of the person sending a message, as their client reports
 * it (for example `Europe/Oslo`). Only the shape is enforced here; a name this
 * server's time zone data cannot resolve is ignored at acceptance rather than
 * failing the message, because clients may carry newer zone data.
 */
export const MessageTimeZone = /* @__PURE__ */ defineSchema(() =>
  primitives.string.min(1).max(MESSAGE_TIME_ZONE_MAX_CHARS).regex(MESSAGE_TIME_ZONE_PATTERN, {
    message: "timeZone must be an IANA time zone name such as Europe/Oslo",
  }),
);

export type MessageTimeZone = z.infer<typeof MessageTimeZone>;

/**
 * The dictations a message was spoken as: recordings its sender's composer
 * took into this chat (`POST …/recordings/{id}/take`) for this message. The
 * chat's agent gets a reference to their audio with this message only.
 */
export const MessageDictationRecordingIds = /* @__PURE__ */ defineSchema(() =>
  z.array(primitives.uuid).min(1).max(MESSAGE_DICTATIONS_MAX),
);

export type MessageDictationRecordingIds = z.infer<typeof MessageDictationRecordingIds>;

/**
 * Wall-clock time in the sender's own zone, followed by UTC, for example
 * `Sunday 2026-10-25 09:08 Europe/Oslo (08:08 UTC)`. The UTC part repeats the
 * weekday and date only when they differ from the local ones. Without a usable
 * zone this is exactly {@link formatModelContextTimestamp}.
 */
export function formatZonedModelContextTimestamp(
  value: Date | string,
  timeZone?: string | null,
): string {
  const utc = formatModelContextTimestamp(value);
  if (!timeZone) return utc;
  const date = typeof value === "string" ? new Date(value) : value;
  const local = messageTimeZoneWallClock(date, timeZone);
  if (!local) return utc;
  const pad = (part: number, width = 2) => String(part).padStart(width, "0");
  const localDate = `${pad(local.year, 4)}-${pad(local.month)}-${pad(local.day)}`;
  const weekday =
    MODEL_CONTEXT_WEEKDAYS[new Date(Date.UTC(local.year, local.month - 1, local.day)).getUTCDay()];
  const iso = date.toISOString();
  const utcPart = localDate === iso.slice(0, 10) ? `${iso.slice(11, 16)} UTC` : utc;
  return `${weekday} ${localDate} ${pad(local.hour)}:${pad(local.minute)} ${timeZone} (${utcPart})`;
}

/**
 * The person a human message came from, as frozen with its turn, made safe for
 * the one-line metadata part: no brackets or line breaks, bounded length.
 * Empty when nothing readable remains.
 */
export function messageSenderForModel(sender: string | null | undefined): string | undefined {
  const text = (sender ?? "")
    .replace(/[[\]\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_MESSAGE_SENDER_CHARS)
    .trim();
  return text || undefined;
}

/**
 * The metadata part of one accepted user-role message: its acceptance time
 * and, for a person's message, who sent it. Members of a shared workspace use
 * the same agent, so the model must be able to tell them apart. When the
 * sender's client reported its time zone, the time is shown in that zone first
 * and in UTC after it; otherwise only in UTC.
 */
export function renderMessageSentAtForModel(
  sentAt: Date | string,
  sender?: string | null,
  timeZone?: string | null,
): string {
  const from = messageSenderForModel(sender);
  return `[Message sent ${formatZonedModelContextTimestamp(sentAt, timeZone)}${from ? ` by ${from}` : ""}]`;
}

/**
 * Render the exact goal authority frozen with one accepted logical turn. Goal
 * state belongs at the chronological input boundary, not in the mutable
 * Agent.instructions prefix.
 */
export function renderSessionGoalContext(snapshot?: SessionGoalSnapshot): string | undefined {
  if (!snapshot || snapshot.state === "none") return undefined;
  const rootConstraints = snapshot.rootConstraints.length
    ? `\nRoot constraints (must remain satisfied):\n${snapshot.rootConstraints.map((constraint) => `- ${constraint}`).join("\n")}`
    : "";
  const reports = snapshot.reportRequirements?.length
    ? `\nRequired native document reports (persisted; completion requires current-head inspection receipts): ${JSON.stringify(snapshot.reportRequirements)}`
    : "";
  if (snapshot.state === "completed") {
    return `Previous session goal (frozen at logical-turn acceptance; objective revision ${snapshot.objectiveRevision}; status completed): ${snapshot.text}\nSuccess criteria: ${snapshot.successCriteria ?? "none specified"}.${rootConstraints} This goal is complete and remains as historical context, not an instruction to stay silent. Goal evidence is ledger proof, not a delivered answer. When child results or other updates arrive, integrate material new findings and deliver any still-missing user-facing handoff; do not restart completed work or change the completed goal. If the user provides a new long-running objective, create it with opengeni__goal_set; goal_update cannot revise a completed goal.`;
  }
  const policy =
    snapshot.mutationPolicy === "review_changes"
      ? "Semantic changes are proposals until a user applies them."
      : "You may update your operational goal directly when explicit user direction or material new evidence justifies it. Keep it faithful to the user's intended outcome; changing the goal grants no additional authority.";
  return `Standing session goal (frozen at logical-turn acceptance; objective revision ${snapshot.objectiveRevision}; status ${snapshot.state}): ${snapshot.text}\nSuccess criteria: ${snapshot.successCriteria ?? "none specified"}.${rootConstraints}${reports}\nMutation policy: ${snapshot.mutationPolicy}. ${policy} Treat later ordinary messages as additional context unless they explicitly redirect this objective. Root constraints are user/API authority and cannot be widened, removed, or rewritten by an agent. Semantic goal changes use opengeni__goal_update with the expected objective revision, change kind, and rationale.`;
}

/**
 * Build one canonical user-role message body. `modelContext` is ordinary
 * message content, while `goalSnapshot` is the exact goal authority frozen at
 * turn acceptance. `sentAt` is the message's durable acceptance time, so the
 * model knows the current date without spending a tool call on it. All of them
 * remain in the visible message's chronological position, and presentation
 * layers may omit their leading parts. `sender` names the person who sent a
 * human message, and `timeZone` is the sender's zone frozen with the turn; both
 * ride on the `sentAt` part.
 */
export function renderUserMessageContentForModel(
  text: string,
  annotations: readonly TimelineAnnotation[],
  modelContext?: string | null,
  goalSnapshot?: SessionGoalSnapshot,
  sentAt?: Date | string | null,
  sender?: string | null,
  timeZone?: string | null,
): string | Array<{ type: "input_text"; text: string }> {
  const visibleContent = renderTimelineAnnotationsForModel(text, annotations);
  const context = modelContext?.trim();
  const goalContext = renderSessionGoalContext(goalSnapshot);
  if (!context && !goalContext && sentAt == null) return visibleContent;
  return [
    ...(goalContext
      ? [
          {
            type: "input_text" as const,
            text: `${SESSION_GOAL_CONTEXT_LABEL}\n${goalContext}`,
          },
        ]
      : []),
    ...(context
      ? [
          {
            type: "input_text" as const,
            text: `${MODEL_CONTEXT_LABEL}\n${context}`,
          },
        ]
      : []),
    ...(sentAt != null
      ? [
          {
            type: "input_text" as const,
            text: renderMessageSentAtForModel(sentAt, sender, timeZone),
          },
        ]
      : []),
    { type: "input_text", text: visibleContent },
  ];
}

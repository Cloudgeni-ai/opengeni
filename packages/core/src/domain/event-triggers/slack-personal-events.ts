import type { EventTypeDescriptor } from "@opengeni/contracts";
import type { EventFieldKind } from "./event-data-shapes";
import { oneLine, truncateText, type NormalizedEventInput } from "./normalize";

/**
 * One person's Slack direct messages with other people as automation events.
 * Intake (slack-personal-source.ts) decides whose conversation a message is;
 * this file reads Slack's callback and words the event. A stored delivery
 * keeps only the fields below, never Slack's own envelope, so it says nothing
 * about other people who connected Slack.
 */

export const SLACK_PERSONAL_MESSAGE_RECEIVED = "message.received";
export const SLACK_PERSONAL_MESSAGE_SENT = "message.sent";

const TEXT_MAX_CHARS = 4_000;
/** New messages people write. Everything else is an edit, a deletion or a notice from Slack. */
const WRITTEN_SUBTYPES = new Set(["file_share", "me_message", "thread_broadcast"]);

type Json = Record<string, unknown>;

function object(value: unknown): Json | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
}

function text(value: unknown, max = 256): string | null {
  return typeof value === "string" && value.length > 0 ? value.slice(0, max) : null;
}

export type SlackConversationKind = "direct" | "group";

/** One new direct message as Slack's callback carries it, before anyone's part in it is known. */
export type SlackDirectMessage = {
  channelId: string;
  kind: SlackConversationKind;
  /** Who wrote it, and the Slack teams the callback names for them. */
  authorId: string;
  authorTeamIds: string[];
  /** The people, never bots, the callback says can see it. */
  visibleTo: Array<{ teamId: string; userId: string }>;
  /** Every Slack team the callback names, where an owner's source may be. */
  teamIds: string[];
  /** Sent with an app's token, as the person or as the app. */
  sentWithApp: boolean;
  /** Sent with this deployment's own Slack app. */
  sentWithOpengeni: boolean;
  text: string;
  files: number;
  ts: string;
  threadTs: string | null;
};

/** The kind of direct conversation of a message callback; null for a channel's. */
export function slackDirectConversationKind(event: Json): SlackConversationKind | null {
  if (event.channel_type === "im") return "direct";
  if (event.channel_type === "mpim") return "group";
  if (event.channel_type === undefined || event.channel_type === null) {
    return text(event.channel, 64)?.startsWith("D") ? "direct" : null;
  }
  return null;
}

/** The new direct message a verified callback carries; null for every other callback. */
export function slackDirectMessage(envelope: Json): SlackDirectMessage | null {
  const event = object(envelope.event);
  if (envelope.type !== "event_callback" || event?.type !== "message") return null;
  const kind = slackDirectConversationKind(event);
  const subtype = text(event.subtype, 64);
  if (!kind || event.hidden === true || (subtype && !WRITTEN_SUBTYPES.has(subtype))) return null;
  const channelId = text(event.channel, 64);
  const authorId = text(event.user, 64);
  const ts = text(event.ts, 64);
  if (!channelId || !authorId || !ts) return null;
  const envelopeTeam = text(envelope.team_id, 64);
  const visibleTo = (Array.isArray(envelope.authorizations) ? envelope.authorizations : [])
    .map(object)
    .flatMap((authorization) => {
      const userId = text(authorization?.user_id, 64);
      const teamId = text(authorization?.team_id, 64) ?? envelopeTeam;
      return userId && teamId && authorization?.is_bot === false ? [{ teamId, userId }] : [];
    });
  // Slack names the author's own team when the conversation spans several.
  const named = [event.user_team, event.source_team].flatMap((value) => text(value, 64) ?? []);
  const authorTeamIds = [
    ...new Set(named.length > 0 ? named : [text(event.team, 64) ?? envelopeTeam ?? ""]),
  ].filter(Boolean);
  const appId = text(object(event.bot_profile)?.app_id, 64) ?? text(event.app_id, 64);
  const threadTs = text(event.thread_ts, 64);
  return {
    channelId,
    kind,
    authorId,
    authorTeamIds,
    visibleTo,
    teamIds: [
      ...new Set(
        [
          envelopeTeam,
          text(envelope.context_team_id, 64),
          text(event.team, 64),
          ...authorTeamIds,
          ...visibleTo.map((entry) => entry.teamId),
        ].filter((teamId) => teamId !== null),
      ),
    ],
    sentWithApp: Boolean(event.bot_id || event.bot_profile || appId),
    sentWithOpengeni: appId !== null && appId === text(envelope.api_app_id, 64),
    text: typeof event.text === "string" ? truncateText(event.text, TEXT_MAX_CHARS) : "",
    files: Array.isArray(event.files) ? event.files.length : 0,
    ts,
    threadTs,
  };
}

/** One direct message as its owner's delivery keeps it. */
export type SlackPersonalMessage = {
  direction: "received" | "sent";
  teamId: string;
  channelId: string;
  kind: SlackConversationKind;
  userId: string;
  userName: string | null;
  /** The other person, for a message the owner sent to one person. */
  toId: string | null;
  toName: string | null;
  sentWithOpengeni: boolean;
  text: string;
  files: number;
  ts: string;
  threadTs: string | null;
};

/** A Slack timestamp (`1700000000.000100`) as a date. */
function slackTime(ts: string): Date | null {
  const seconds = Number(ts);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(Math.round(seconds * 1000)) : null;
}

/**
 * One direct message as its owner's event. A message Opengeni's own Slack app
 * wrote, for the owner or the other person, counts as Opengeni's own event,
 * so two automations that answer each other don't keep each other going.
 */
export function slackPersonalMessageEvent(
  message: SlackPersonalMessage,
  receivedAt: Date,
): NormalizedEventInput {
  const sent = message.direction === "sent";
  const inThread = message.threadTs !== null && message.threadTs !== message.ts;
  const where = message.kind === "group" ? "group direct message" : "direct message";
  const who = sent
    ? message.toId
      ? ` to ${message.toName ?? message.toId}`
      : ""
    : ` from ${message.userName ?? message.userId}`;
  return {
    externalId: `${message.channelId}:${message.ts}`,
    type: sent ? SLACK_PERSONAL_MESSAGE_SENT : SLACK_PERSONAL_MESSAGE_RECEIVED,
    occurredAt: slackTime(message.ts) ?? receivedAt,
    subject: `${message.channelId}:${message.threadTs ?? message.ts}`,
    summary: oneLine(`Slack ${where}${who}: ${message.text || "(no text)"}`, 300),
    url: `https://app.slack.com/client/${encodeURIComponent(message.teamId)}/${encodeURIComponent(message.channelId)}`,
    actor: {
      kind: message.sentWithOpengeni ? "opengeni" : "person",
      name: message.userName ?? message.userId,
    },
    data: Object.fromEntries(
      Object.entries({
        conversation: { id: message.channelId, type: message.kind },
        user: message.userId,
        user_name: message.userName,
        to: message.toId,
        to_name: message.toName,
        text: message.text || null,
        in_thread: inThread,
        ts: message.ts,
        thread_ts: message.threadTs,
        files: message.files > 0 ? message.files : null,
      }).filter(([, value]) => value !== null),
    ),
  };
}

/** The stored body of one direct message. */
export function slackPersonalDeliveryBody(message: SlackPersonalMessage): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ message }));
}

/** The event a stored delivery carries, to replay it. */
export function slackPersonalDeliveryEvents(
  body: Uint8Array,
  receivedAt: Date,
): NormalizedEventInput[] {
  let stored: Json | null;
  try {
    stored = object(object(JSON.parse(new TextDecoder().decode(body)))?.message);
  } catch {
    return [];
  }
  const teamId = text(stored?.teamId, 64);
  const channelId = text(stored?.channelId, 64);
  const userId = text(stored?.userId, 64);
  const ts = text(stored?.ts, 64);
  if (!stored || !teamId || !channelId || !userId || !ts) return [];
  return [
    slackPersonalMessageEvent(
      {
        direction: stored.direction === "sent" ? "sent" : "received",
        teamId,
        channelId,
        kind: stored.kind === "group" ? "group" : "direct",
        userId,
        userName: text(stored.userName),
        toId: text(stored.toId, 64),
        toName: text(stored.toName),
        sentWithOpengeni: stored.sentWithOpengeni === true,
        text: text(stored.text, TEXT_MAX_CHARS * 2) ?? "",
        files: typeof stored.files === "number" ? stored.files : 0,
        ts,
        threadTs: text(stored.threadTs, 64),
      },
      receivedAt,
    ),
  ];
}

const MESSAGE_FIELDS: Array<[string, string]> = [
  ["data.conversation.id", "The conversation's Slack id"],
  ["data.conversation.type", "direct (one other person) or group"],
  ["data.user", "The Slack user id of who wrote it"],
  ["data.user_name", "The name of who wrote it, when Slack gives it"],
  ["data.text", "The message text"],
  ["data.in_thread", "Whether it is a reply in a thread"],
  ["data.ts", "The message's Slack timestamp, which identifies it in the conversation"],
  ["data.thread_ts", "The Slack timestamp of the thread's first message, in a thread"],
];
const SENT_FIELDS: Array<[string, string]> = [
  ["data.to", "The Slack user id of the other person, in a direct conversation"],
  ["data.to_name", "The other person's name, when Slack gives it"],
];

/** The catalog's fields that aren't text, so a condition on one gets a value it can match. */
export const SLACK_PERSONAL_FIELD_KINDS: Readonly<Record<string, EventFieldKind>> = {
  "data.in_thread": "boolean",
};

/** The event types of a "Slack (your DMs)" source. */
export function slackPersonalEventTypeCatalog(): EventTypeDescriptor[] {
  return [
    {
      type: SLACK_PERSONAL_MESSAGE_RECEIVED,
      description: "Someone else wrote in one of your direct messages",
      fields: MESSAGE_FIELDS,
    },
    {
      type: SLACK_PERSONAL_MESSAGE_SENT,
      description: "You wrote in one of your direct messages",
      fields: [...MESSAGE_FIELDS, ...SENT_FIELDS],
    },
  ].map((entry) => ({
    type: entry.type,
    description: entry.description,
    fields: entry.fields.map(([field, description]) => ({ field, description })),
    argumentsSchema: null,
    available: true,
    unavailableReason: null,
    unavailableReasonCode: null,
    unavailableReasonDetail: null,
  }));
}

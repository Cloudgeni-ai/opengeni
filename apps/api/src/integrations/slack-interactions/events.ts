import {
  type WorkspaceSlackReactionSummonSettings,
  workspaceSlackReactionChannelAllowed,
} from "@opengeni/contracts";
import type {
  SlackInstallationRoute,
  SlackInteractionInboxEntry,
  SlackInteractionTriggerKind,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { SLACK_AGENT_SUGGESTION_ASK_ACTION_ID } from "../slack-agents";
import { slackMessageBotName, slackMessageText } from "../slack-bot/messages";
import { isSlackDirectMessageConversation } from "../slack-routing";
import {
  MAX_SLACK_INPUT_CHARS,
  boundedString,
  boundedText,
  isDirectMessageShortcut,
  slackRouteKey,
} from "./text";
import { recordOrNull } from "@opengeni/contracts/values";

export const SLACK_SIGNATURE_REPLAY_WINDOW_SECONDS = 300;

export const SLACK_DELIVERY_EVENT_TYPES = [
  "agent.message.completed",
  "session.humanInput.requested",
  "session.requiresAction",
  "turn.completed",
  "turn.failed",
  "turn.cancelled",
  "session.status.changed",
  // Orchestration surfacing. Both are filtered again inside the pump: the
  // workspace must have opted in (both notices default off), and then only a
  // `child_requires_action` notice and a `limits` / `max_auto_continuations`
  // goal pause reach Slack, so the thread stays quiet for the deferred child
  // lifecycle kinds and for human/API/agent pauses the human already made.
  "system.update.pending",
  "goal.paused",
] as const;

export type NormalizedSlackInteraction = {
  providerEventId: string;
  providerMessageId: string;
  slackTeamId: string;
  slackUserId: string;
  slackChannelId: string;
  slackMessageTs: string;
  slackThreadTs: string | null;
  triggerKind: SlackInteractionTriggerKind;
  text: string;
  hasFiles: boolean;
};

export function slackInteractionRoutePolicy(
  entry: Pick<
    SlackInteractionInboxEntry,
    "triggerKind" | "slackChannelId" | "slackThreadTs" | "slackMessageTs" | "slackUserId"
  >,
  options: { privateHandoff?: boolean } = {},
) {
  const directMessageShortcut = isDirectMessageShortcut(entry) || options.privateHandoff === true;
  const source = slackRouteKey(entry.slackChannelId, entry.slackThreadTs ?? entry.slackMessageTs);
  return {
    directMessageShortcut,
    requiresChannelAccess: !directMessageShortcut,
    visibility:
      entry.triggerKind === "dm" || directMessageShortcut
        ? ("private" as const)
        : ("workspace" as const),
    // A human-to-human DM may be shared by multiple linked workspace users. The
    // signed shortcut authorizes only the invoking user, so the pre-ack route
    // must keep each user's private reservation distinct until it is rekeyed to
    // that user's Opengeni bot-DM thread.
    initialRouteKey: directMessageShortcut
      ? `${source}:shortcut-user:${entry.slackUserId}`
      : source,
  };
}

export function verifySlackRequestSignature(
  input: {
    timestamp: string | null;
    signature: string | null;
    rawBody: string;
  },
  signingSecret: string,
  nowMs = Date.now(),
): boolean {
  if (
    !/^\d{1,16}$/.test(input.timestamp ?? "") ||
    !/^v0=[0-9a-f]{64}$/.test(input.signature ?? "")
  ) {
    return false;
  }
  const timestamp = Number(input.timestamp);
  if (!Number.isSafeInteger(timestamp)) return false;
  const nowSeconds = Math.floor(nowMs / 1000);
  if (Math.abs(nowSeconds - timestamp) > SLACK_SIGNATURE_REPLAY_WINDOW_SECONDS) return false;
  const expected = `v0=${createHmac("sha256", signingSecret)
    .update(`v0:${input.timestamp}:${input.rawBody}`)
    .digest("hex")}`;
  const actualBytes = Buffer.from(input.signature!, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

export function slackEventInboxEntry(
  payload: unknown,
  bot: Pick<SlackInstallationRoute, "botId" | "botUserId">,
): NormalizedSlackInteraction | null {
  const envelope = recordOrNull(payload);
  if (!envelope || envelope.type !== "event_callback") return null;
  const event = recordOrNull(envelope.event);
  const teamId = boundedString(envelope.team_id, 64);
  const eventId = boundedString(envelope.event_id, 256);
  if (!event || !teamId || !eventId) return null;
  // Apps and bots never invoke Opengeni. Their thread replies are recorded as
  // context only, so a later mention in the thread sees them.
  if (event.bot_id || event.bot_profile || event.subtype === "bot_message")
    return slackAppThreadContextEntry(event, envelope, bot);
  if (event.subtype || event.user === bot.botUserId) return null;
  const userId = boundedString(event.user, 64);
  const channelId = boundedString(event.channel, 64);
  const timestamp = boundedString(event.ts, 64);
  const threadTimestamp = boundedString(event.thread_ts, 64);
  const hasFiles =
    Array.isArray(event.files) &&
    event.files.some((file) => boundedString(recordOrNull(file)?.id, 64));
  const text = boundedText(event.text) ?? (hasFiles ? "(file-only Slack invocation)" : null);
  if (!userId || !channelId || !timestamp || !text) return null;
  let triggerKind: SlackInteractionTriggerKind;
  const explicitlyMentionsBot = text.includes(`<@${bot.botUserId}>`);
  if (
    event.type === "app_mention" ||
    (event.type === "message" && threadTimestamp && explicitlyMentionsBot)
  ) {
    // A mention is always an explicit invocation. In particular, a mention in
    // an otherwise-unmapped existing thread adopts that thread as the new
    // Opengeni session surface; only ordinary message replies require a
    // pre-existing route.
    triggerKind = "app_mention";
  } else if (event.type === "message" && threadTimestamp) {
    triggerKind = "thread_reply";
  } else if (event.type === "message" && event.channel_type === "im") {
    triggerKind = "dm";
  } else {
    return null;
  }
  return {
    providerEventId: eventId,
    providerMessageId: `${teamId}:${channelId}:${timestamp}`,
    slackTeamId: teamId,
    slackUserId: userId,
    slackChannelId: channelId,
    slackMessageTs: timestamp,
    slackThreadTs: threadTimestamp,
    triggerKind,
    text,
    hasFiles,
  };
}

/**
 * An app or bot's reply in a channel thread, recorded as an untagged thread
 * reply: the context a later mention in that thread reads. Opengeni's own
 * posts (replies and status messages) are left out; its session already has
 * them. Direct messages are left out too, because a thread reply there would
 * start a turn. The text names the app, so the context can attribute it.
 */
function slackAppThreadContextEntry(
  event: Record<string, unknown>,
  envelope: Record<string, unknown>,
  bot: Pick<SlackInstallationRoute, "botId" | "botUserId">,
): NormalizedSlackInteraction | null {
  if (event.type !== "message") return null;
  if (event.subtype !== undefined && event.subtype !== "bot_message") return null;
  if (event.bot_id === bot.botId || event.user === bot.botUserId) return null;
  const teamId = boundedString(envelope.team_id, 64);
  const eventId = boundedString(envelope.event_id, 256);
  const channelId = boundedString(event.channel, 64);
  const timestamp = boundedString(event.ts, 64);
  const threadTimestamp = boundedString(event.thread_ts, 64);
  const authorId = boundedString(event.user, 64) ?? boundedString(event.bot_id, 64);
  if (!teamId || !eventId || !channelId || !timestamp || !authorId) return null;
  if (!threadTimestamp || threadTimestamp === timestamp) return null;
  if (
    event.channel_type === "im" ||
    isSlackDirectMessageConversation({ triggerKind: "thread_reply", slackChannelId: channelId })
  )
    return null;
  const hasFiles =
    Array.isArray(event.files) &&
    event.files.some((file) => boundedString(recordOrNull(file)?.id, 64));
  const content = boundedText(slackMessageText(event)) ?? (hasFiles ? "(files only)" : null);
  if (!content) return null;
  const appName = slackMessageBotName(event);
  const label = event.user
    ? `[sent with the app ${appName || boundedString(event.bot_id, 64) || "unknown"}]`
    : `[posted by the app ${appName || "unnamed"}]`;
  return {
    providerEventId: eventId,
    providerMessageId: `${teamId}:${channelId}:${timestamp}`,
    slackTeamId: teamId,
    slackUserId: authorId,
    slackChannelId: channelId,
    slackMessageTs: timestamp,
    slackThreadTs: threadTimestamp,
    triggerKind: "thread_reply",
    text: `${label} ${content}`.slice(0, MAX_SLACK_INPUT_CHARS),
    hasFiles,
  };
}

export function slackReactionInboxEntry(
  payload: unknown,
  bot: Pick<SlackInstallationRoute, "botUserId">,
  settings: WorkspaceSlackReactionSummonSettings,
): NormalizedSlackInteraction | null {
  const envelope = recordOrNull(payload);
  if (!envelope || envelope.type !== "event_callback") return null;
  const event = recordOrNull(envelope.event);
  const item = recordOrNull(event?.item);
  const teamId = boundedString(envelope.team_id, 64);
  const eventId = boundedString(envelope.event_id, 256);
  const userId = boundedString(event?.user, 64);
  const reaction = boundedString(event?.reaction, 64);
  const channelId = boundedString(item?.channel, 64);
  const timestamp = boundedString(item?.ts, 64);
  if (
    !settings.enabled ||
    !event ||
    event.type !== "reaction_added" ||
    item?.type !== "message" ||
    !teamId ||
    !eventId ||
    !userId ||
    userId === bot.botUserId ||
    !reaction ||
    reaction !== settings.emoji ||
    !channelId ||
    !workspaceSlackReactionChannelAllowed(settings, channelId) ||
    !timestamp
  ) {
    return null;
  }
  const stableReactionIdentity = createHash("sha256")
    .update([teamId, userId, channelId, timestamp, reaction].join("\n"))
    .digest("hex");
  return {
    providerEventId: eventId,
    providerMessageId: `reaction:${stableReactionIdentity}`,
    slackTeamId: teamId,
    slackUserId: userId,
    slackChannelId: channelId,
    slackMessageTs: timestamp,
    slackThreadTs: null,
    triggerKind: "reaction",
    // Store only the exact emoji name before authorization/content fetch. The
    // provider message and bounded thread are projected at durable claim time.
    text: reaction,
    hasFiles: false,
  };
}

const SLACK_BLOCK_ACTION_IDS = new Set([
  "opengeni.approval.approve",
  "opengeni.approval.reject",
  "opengeni.human_input.select",
  "opengeni.human_input.skip",
  "opengeni.session.status",
  "opengeni.session.pause",
  "opengeni.session.resume",
  "opengeni.shared_result.publish",
  "opengeni.route.select",
  "opengeni.route.cancel",
  "opengeni.agent_proposal.create",
  "opengeni.agent_proposal.cancel",
  SLACK_AGENT_SUGGESTION_ASK_ACTION_ID,
]);

export function normalizedBlockActionInteraction(
  payload: Record<string, unknown>,
): NormalizedSlackInteraction {
  const team = recordOrNull(payload.team);
  const user = recordOrNull(payload.user);
  const channel = recordOrNull(payload.channel);
  const container = recordOrNull(payload.container);
  const message = recordOrNull(payload.message);
  const action = Array.isArray(payload.actions) ? recordOrNull(payload.actions[0]) : null;
  const teamId = boundedString(team?.id, 64);
  const userId = boundedString(user?.id, 64);
  const channelId = boundedString(channel?.id, 64) ?? boundedString(container?.channel_id, 64);
  const messageTs = boundedString(message?.ts, 64) ?? boundedString(container?.message_ts, 64);
  const threadTs = boundedString(message?.thread_ts, 64);
  const actionTs = boundedString(action?.action_ts, 64) ?? boundedString(payload.action_ts, 64);
  const actionId = boundedString(action?.action_id, 128);
  // A button carries its handle as `value`; a menu, as its selected option's.
  const handleId =
    boundedString(action?.value, 64) ??
    (action?.type === "static_select"
      ? boundedString(recordOrNull(action.selected_option)?.value, 64)
      : null);
  if (
    !teamId ||
    !userId ||
    !channelId ||
    !messageTs ||
    !actionTs ||
    !actionId ||
    !SLACK_BLOCK_ACTION_IDS.has(actionId) ||
    !handleId ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(handleId) ||
    !Array.isArray(payload.actions) ||
    payload.actions.length !== 1
  ) {
    throw new HTTPException(400, { message: "invalid Slack block action" });
  }
  const identity = createHash("sha256")
    .update([teamId, userId, channelId, messageTs, actionTs, actionId, handleId].join("\n"))
    .digest("hex");
  return {
    providerEventId: `block:${identity}`,
    providerMessageId: `block:${identity}`,
    slackTeamId: teamId,
    slackUserId: userId,
    slackChannelId: channelId,
    slackMessageTs: messageTs,
    slackThreadTs: threadTs,
    triggerKind: "block_action",
    text: `${actionId}:${handleId}`,
    hasFiles: false,
  };
}

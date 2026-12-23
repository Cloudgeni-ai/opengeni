import type { Settings } from "@opengeni/config";
import { SlackBotProviderError, boundedSlackString, nullableBoundedSlackString } from "./api";
import { recordOrNull, stringOrEmpty } from "@opengeni/contracts/values";

/** Bounded projection cap for one search result's content excerpt. */
const MAX_SEARCH_CONTENT_CHARS = 2_000;

/** An Opengeni web URL that is safe to put in a Slack message, or null. */
export function safeSlackWebUrl(
  settings: Pick<Settings, "webBaseUrl" | "publicBaseUrl">,
  pathname: string,
): string | null {
  const base = settings.webBaseUrl ?? settings.publicBaseUrl;
  if (!base) return null;
  try {
    const url = new URL(pathname, base);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

export function projectChannel(value: unknown) {
  const channel = recordOrNull(value);
  const id = stringOrEmpty(channel?.id);
  if (!channel || !id) return null;
  return {
    id,
    name: boundedSlackString(channel.name, 256),
    isPrivate: channel.is_private === true,
    isMember: channel.is_member === true,
    isDirectMessage: channel.is_im === true,
    isMpim: channel.is_mpim === true,
    userId: nullableBoundedSlackString(channel.user, 128),
    isArchived: channel.is_archived === true,
    isShared: channel.is_shared === true,
    isExternallyShared: channel.is_ext_shared === true,
    isOrgShared: channel.is_org_shared === true,
    isPendingExternallyShared: channel.is_pending_ext_shared === true,
    contextTeamId: nullableBoundedSlackString(channel.context_team_id, 128),
    connectedTeamIds: slackStringArrayOrNull(channel.connected_team_ids, 128),
    sharedTeamIds: slackStringArrayOrNull(channel.shared_team_ids, 128),
    topic: boundedSlackString(recordOrNull(channel.topic)?.value, 1_024),
    purpose: boundedSlackString(recordOrNull(channel.purpose)?.value, 1_024),
    numMembers:
      typeof channel.num_members === "number" && Number.isSafeInteger(channel.num_members)
        ? channel.num_members
        : null,
  };
}

/** A private route needs live provider proof of the exact linked requester's bot IM. */
export function assertSlackPrivateTaskRecipient(
  channel: { isDirectMessage: boolean; isMpim: boolean; userId: string | null },
  slackUserId: string,
): void {
  if (!channel.isDirectMessage || channel.isMpim || channel.userId !== slackUserId) {
    throw new SlackBotProviderError("private_task_recipient_changed");
  }
}

export function projectSlackTaskPolicyUser(value: unknown, installationTeamId: string) {
  const user = recordOrNull(value);
  const id = stringOrEmpty(user?.id);
  const teamId = nullableBoundedSlackString(user?.team_id ?? user?.team, 128);
  if (!user || !id) return null;
  const guestFactsPresent =
    typeof user.is_restricted === "boolean" && typeof user.is_ultra_restricted === "boolean";
  const explicitExternal = typeof user.is_external === "boolean" ? user.is_external : null;
  return {
    id,
    teamId,
    isGuest: guestFactsPresent
      ? user.is_restricted === true || user.is_ultra_restricted === true
      : null,
    isExternal:
      explicitExternal !== null
        ? explicitExternal
        : teamId === null
          ? null
          : teamId !== installationTeamId,
  };
}

function slackStringArrayOrNull(value: unknown, maxLength: number): string[] | null {
  if (!Array.isArray(value)) return null;
  const result: string[] = [];
  for (const item of value) {
    const bounded = boundedSlackString(item, maxLength);
    if (!bounded) return null;
    result.push(bounded);
  }
  return [...new Set(result)].sort();
}

/**
 * Bounded projections of `assistant.search.context` results. Content excerpts
 * are capped, Slack's rich `blocks` and context messages are deliberately
 * dropped, and permalinks are kept only when they are https URLs.
 */
export function projectSearchMessage(value: unknown) {
  const message = recordOrNull(value);
  const channelId = stringOrEmpty(message?.channel_id);
  const ts = stringOrEmpty(message?.message_ts);
  if (!message || !channelId || !ts) return null;
  return {
    channelId,
    channelName: boundedSlackString(message.channel_name, 256),
    ts,
    authorUserId: boundedSlackString(message.author_user_id, 64),
    authorName: boundedSlackString(message.author_name, 256),
    isAuthorBot: message.is_author_bot === true,
    content: boundedSlackString(message.content, MAX_SEARCH_CONTENT_CHARS),
    permalink: safeSlackPermalink(message.permalink),
  };
}

export function projectSearchFile(value: unknown) {
  const file = recordOrNull(value);
  const id = stringOrEmpty(file?.file_id);
  if (!file || !id) return null;
  return {
    id,
    title: boundedSlackString(file.title, 512),
    filetype: boundedSlackString(file.file_type, 128),
    authorUserId: boundedSlackString(file.author_user_id, 64),
    authorName: boundedSlackString(file.author_name, 256),
    dateCreated: slackUnixSeconds(file.date_created),
    dateUpdated: slackUnixSeconds(file.date_updated),
    content: boundedSlackString(file.content, MAX_SEARCH_CONTENT_CHARS),
    permalink: safeSlackPermalink(file.permalink),
  };
}

export function projectSearchChannel(value: unknown) {
  const channel = recordOrNull(value);
  const name = stringOrEmpty(channel?.name);
  if (!channel || !name) return null;
  return {
    name: boundedSlackString(name, 256),
    topic: boundedSlackString(channel.topic, 512),
    purpose: boundedSlackString(channel.purpose, 512),
    creatorUserId: boundedSlackString(channel.creator_user_id, 64),
    dateCreated: slackUnixSeconds(channel.date_created),
    permalink: safeSlackPermalink(channel.permalink),
  };
}

function slackUnixSeconds(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function safeSlackPermalink(value: unknown): string | null {
  // An over-long URL is dropped, never truncated into a still-parseable one.
  const raw = typeof value === "string" && value.length <= 1_024 ? value : "";
  if (!raw) return null;
  try {
    return new URL(raw).protocol === "https:" ? raw : null;
  } catch {
    return null;
  }
}

export function projectUser(value: unknown) {
  const user = recordOrNull(value);
  const id = stringOrEmpty(user?.id);
  if (!user || !id) return null;
  const profile = recordOrNull(user.profile);
  return {
    id,
    name: boundedSlackString(user.name, 256),
    displayName: boundedSlackString(profile?.display_name, 256),
    realName: boundedSlackString(profile?.real_name, 256),
    isBot: user.is_bot === true,
    deleted: user.deleted === true,
  };
}

import {
  type ApiRouteDeps,
  type SlackChannelType,
  SlackChannelTypeUnavailableError,
} from "@opengeni/core";
import {
  type SlackInstallationRoute,
  isDatabaseConnectionLoss,
  isRetryableDatabaseTransportFailure,
} from "@opengeni/db";
import { SlackBotProviderError } from "../slack-bot/api";
import { createOpenGeniSlackBotInteractionClient } from "../slack-bot/create-client";
import { SLACK_INTERACTION_BOT_SUBJECT_ID } from "./text";

/** Slack resends a callback it gets no answer to within three seconds. */
const LOOKUP_WAIT_MS = 1_500;
/** A channel can be made private, so an answer isn't kept for long. */
const KEPT_FOR_MS = 10 * 60_000;
/** A refusal can end when someone changes the app's permissions. */
const REFUSAL_KEPT_FOR_MS = 60_000;
const MAX_KEPT = 2_000;

type Kept = { type: Promise<SlackChannelType | null>; until: number };
const kept = new Map<string, Kept>();

const PASSING_SLACK_CODES = new Set([
  "fatal_error",
  "internal_error",
  "invalid_response",
  "rate_limited",
  "ratelimited",
  "request_timeout",
  "service_unavailable",
  "transport_error",
]);

function passingFailure(error: unknown): boolean {
  if (error instanceof SlackBotProviderError) {
    return PASSING_SLACK_CODES.has(error.code) || /^http_(408|429|5\d\d)$/u.test(error.code);
  }
  return isDatabaseConnectionLoss(error) || isRetryableDatabaseTransportFailure(error);
}

async function askSlack(
  deps: ApiRouteDeps,
  installation: SlackInstallationRoute,
  channelId: string,
): Promise<SlackChannelType | null> {
  try {
    const client = await createOpenGeniSlackBotInteractionClient(deps, {
      accountId: installation.accountId,
      workspaceId: installation.workspaceId,
      connectionId: installation.connectionId,
      subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
    });
    const channel = await client.verifyChannelAccess(channelId);
    if (channel.isDirectMessage) return "im";
    if (channel.isMpim) return "mpim";
    return channel.isPrivate ? "group" : "channel";
  } catch (error) {
    if (passingFailure(error)) throw new SlackChannelTypeUnavailableError({ cause: error });
    // Slack or the connection refused for good, so asking again won't help.
    console.warn("[slack-interactions] the kind of a Slack channel is unknown", {
      workspaceId: installation.workspaceId,
      code: error instanceof SlackBotProviderError ? error.code : "connection_unavailable",
    });
    return null;
  }
}

/**
 * What kind of conversation a channel id is, or null when Slack won't say.
 * Callers asking about the same channel share one request, and a request that
 * outlasts the wait still finishes, so Slack's next try finds the answer.
 */
export async function slackChannelType(
  deps: ApiRouteDeps,
  installation: SlackInstallationRoute,
  channelId: string,
): Promise<SlackChannelType | null> {
  const key = `${installation.connectionId}:${channelId}`;
  let entry = kept.get(key);
  if (!entry || entry.until <= Date.now()) {
    const type = askSlack(deps, installation, channelId);
    const asked: Kept = { type, until: Date.now() + KEPT_FOR_MS };
    const forget = () => {
      if (kept.get(key) === asked) kept.delete(key);
    };
    // A failure isn't kept, so the next try asks again.
    type.then((answer) => {
      if (answer === null) asked.until = Date.now() + REFUSAL_KEPT_FOR_MS;
    }, forget);
    kept.delete(key);
    kept.set(key, asked);
    if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
    entry = asked;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      entry.type,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new SlackChannelTypeUnavailableError()), LOOKUP_WAIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

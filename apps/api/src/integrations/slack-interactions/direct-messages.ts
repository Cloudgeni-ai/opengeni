import {
  type ApiRouteDeps,
  type SlackDirectMessage,
  recordSlackPersonalMessage,
  slackDirectMessage,
  slackPersonalListeners,
} from "@opengeni/core";
import type { SlackInstallationRoute } from "@opengeni/db";
import { SlackBotProviderError } from "../slack-bot/api";
import { createOpenGeniSlackBotInteractionClient } from "../slack-bot/create-client";
import { slackEventInboxEntry } from "./events";
import { RememberedAnswers } from "./remembered-answer";
import { SLACK_INTERACTION_BOT_SUBJECT_ID, boundedString, record } from "./text";

/**
 * Whose conversation a direct message is in. Slack sends the direct messages
 * of everyone who connected their own account to the same address as the
 * bot's, one callback per message, and `authorizations` names only one of the
 * installations that can see it. So a message to the bot can name the person
 * who wrote it instead of the bot, and that field alone settles only some
 * messages. Slack shows a direct conversation only to who is in it, so for the
 * rest the bot's own token is asked. When Slack doesn't answer that in time,
 * it is asked to send the callback again; nothing is guessed.
 */

/** Slack sends a callback again when it gets no answer within three seconds. */
const ANSWER_WITHIN_MS = 2_400;
const BOT_LOOKUP_WAIT_MS = 1_400;

/** Two people stay the same two, so Slack is asked about a one-to-one (`D…`) once a day. */
const botConversations = new RememberedAnswers<boolean>({
  keptForMs: (_answer, key) => (/:D[^:]*$/u.test(key) ? 24 * 60 : 10) * 60_000,
  max: 10_000,
  timedOut: () => new Error("Slack did not say in time whether the bot is in a conversation"),
});

function isDirectMessageEvent(
  event: Record<string, unknown> | null,
  authorizations: ReadonlyArray<Record<string, unknown> | null>,
): event is Record<string, unknown> {
  if (event?.type !== "message") return false;
  if (event.channel_type === "im" || event.channel_type === "mpim") return true;
  if (event.channel_type !== undefined && event.channel_type !== null) return false;
  // Without a type, a person's own callback can only be a direct message.
  return (
    boundedString(event.channel, 64)?.startsWith("D") === true ||
    (authorizations.length > 0 && authorizations.every((entry) => entry?.is_bot === false))
  );
}

/** What the callback itself says; null when it doesn't settle it. */
function namedConversation(
  event: Record<string, unknown>,
  authorizations: ReadonlyArray<Record<string, unknown> | null>,
  message: SlackDirectMessage | null,
  installation: SlackInstallationRoute | null,
): "bot" | "people" | null {
  // The bot can see it, or wrote it.
  if (authorizations.some((entry) => entry?.is_bot === true)) return "bot";
  if (!installation) return "people";
  if (event.user === installation.botUserId) return "bot";
  // One person wrote it and another can see it, which fills a one-to-one. An
  // app's or Slackbot's message could still be in the bot's own.
  if (
    message?.kind === "direct" &&
    !message.sentWithApp &&
    message.authorId !== "USLACKBOT" &&
    message.visibleTo.some((entry) => entry.userId !== message.authorId)
  ) {
    return "people";
  }
  return null;
}

async function botTakesPart(
  deps: ApiRouteDeps,
  installation: SlackInstallationRoute,
  channelId: string,
): Promise<boolean> {
  return await botConversations.get(
    `${installation.connectionId}:${installation.botUserId}:${channelId}`,
    async () => {
      const client = await createOpenGeniSlackBotInteractionClient(deps, {
        accountId: installation.accountId,
        workspaceId: installation.workspaceId,
        connectionId: installation.connectionId,
        subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
      });
      return await client.takesPartInConversation(channelId);
    },
    BOT_LOOKUP_WAIT_MS,
  );
}

/**
 * What the events route does with a callback:
 *
 * - `other`: not a direct message. Go on as usual.
 * - `bot`: in a conversation with the bot. Go on as usual.
 * - `done`: between people, and recorded for those of them whose automations
 *   listen. Acknowledge it; the bot's conversations never see it.
 * - `resend`: not settled in time. Have Slack send it again.
 */
export type SlackDirectMessageOutcome = "other" | "bot" | "done" | "resend";

export async function handleSlackDirectMessage(
  deps: ApiRouteDeps,
  payload: Record<string, unknown>,
  installation: SlackInstallationRoute | null,
): Promise<SlackDirectMessageOutcome> {
  const deadline = Date.now() + ANSWER_WITHIN_MS;
  const event = record(payload.event);
  const authorizations = (Array.isArray(payload.authorizations) ? payload.authorizations : []).map(
    record,
  );
  if (!isDirectMessageEvent(event, authorizations)) return "other";
  const message = slackDirectMessage(payload);
  const named = namedConversation(event, authorizations, message, installation);
  if (named === "bot") return "bot";
  const fetchOverride = deps.slackFetch ?? deps.eventSourceFetch;
  const personal = {
    db: deps.db,
    settings: deps.settings,
    ...(fetchOverride ? { fetch: fetchOverride } : {}),
  };
  // Logged by what failed only, never with the message.
  const failed = (what: string, error: unknown) =>
    console.warn(`[slack-interactions] ${what}; Slack sends the direct message again`, {
      error:
        error instanceof SlackBotProviderError
          ? error.code
          : error instanceof Error
            ? error.name
            : "unknown",
    });
  const finding = (message ? slackPersonalListeners(personal, message) : Promise.resolve([])).then(
    (found) => ({ found }),
    (error: unknown) => {
      failed("finding who listens failed", error);
      return { found: null };
    },
  );
  if (named === null && installation) {
    // Nothing to keep apart when neither the bot nor an automation would act on it.
    if (!slackEventInboxEntry(payload, installation)) {
      const { found } = await finding;
      if (found?.length === 0) return "done";
    }
    const channelId = boundedString(event.channel, 64);
    if (!channelId) return "done";
    try {
      if (await botTakesPart(deps, installation, channelId)) return "bot";
    } catch (error) {
      failed("asking whether the bot is in the conversation failed", error);
      return "resend";
    }
  }
  const { found } = await finding;
  if (found === null) return "resend";
  // Without a bot here and nobody listening, this team's events are refused as before.
  if (!installation && found.length === 0) return "other";
  if (!message || found.length === 0) return "done";
  const { undecided } = await recordSlackPersonalMessage(personal, {
    message,
    listeners: found,
    deadline,
  });
  return undecided ? "resend" : "done";
}

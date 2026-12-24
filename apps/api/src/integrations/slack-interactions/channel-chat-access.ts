import type { AccessGrant } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  SessionAuthorizationDeniedError,
  requireSessionAuthorization,
} from "@opengeni/core";
import {
  type SlackInteraction,
  type SlackInteractionInboxEntry,
  getVisibleSessionAudience,
} from "@opengeni/db";
import { deterministicUuid } from "../../deterministic-uuid";
import { createOpenGeniSlackBotInteractionClient } from "../slack-bot/create-client";
import { SlackInteractionPermanentError } from "./errors";
import { slackSessionUrl } from "./links";
import { SLACK_INTERACTION_BOT_SUBJECT_ID, slackChannelIsDirectMessage } from "./text";

/**
 * The chat's own rules decide who may act on it from Slack, as in Opengeni: an
 * Only me chat, or one a private Slack conversation started, takes messages
 * only from its owner.
 */
export async function requireSlackChatWriter(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  operation: "session.append" | "session.steer" | "session.control" | "session.human_input.write",
): Promise<void> {
  try {
    await requireSessionAuthorization(deps, grant, { sessionId, operation, surface: "core" });
  } catch (error) {
    if (error instanceof SessionAuthorizationDeniedError) {
      throw new SlackInteractionPermanentError("session_owner_mismatch");
    }
    throw error;
  }
}

/**
 * Whether a chat started in a channel is Only me now. Its owner made it so
 * after it started there, so its answers and questions stay in Opengeni: the
 * channel's members may not see them.
 */
export async function slackChannelChatIsPrivate(
  deps: ApiRouteDeps,
  interaction: SlackInteraction,
): Promise<boolean> {
  if (
    !interaction.sessionId ||
    interaction.visibility === "private" ||
    slackChannelIsDirectMessage(interaction.slackChannelId)
  )
    return false;
  const audience = await getVisibleSessionAudience(
    deps.db,
    interaction.workspaceId,
    interaction.sessionId,
  );
  return audience?.visibility !== "workspace_shared";
}

/**
 * Tell the owner, once per chat, why their channel thread stays quiet. What
 * they sent is already saved, so a notice Slack refuses never fails it.
 */
export async function noticeSlackChannelChatIsPrivate(
  deps: ApiRouteDeps,
  interaction: SlackInteraction,
  entry: SlackInteractionInboxEntry,
): Promise<void> {
  if (!interaction.sessionId) return;
  try {
    if (!(await slackChannelChatIsPrivate(deps, interaction))) return;
    const client = await createOpenGeniSlackBotInteractionClient(deps, {
      accountId: entry.accountId,
      workspaceId: entry.workspaceId,
      connectionId: entry.connectionId,
      subjectId: SLACK_INTERACTION_BOT_SUBJECT_ID,
    });
    const link = slackSessionUrl(deps, interaction.workspaceId, interaction.sessionId);
    await client.postMessage({
      operationId: deterministicUuid(`slack-only-me-chat:${interaction.id}`),
      channelId: interaction.slackChannelId,
      threadTimestamp: interaction.slackThreadTs,
      text: `This chat is Only me, so its replies stay in Opengeni.${link ? ` <${link}|Open chat>` : ""}`,
    });
  } catch (error) {
    console.warn("[slack-interactions] Only me notice not posted", {
      interactionId: interaction.id,
      error: error instanceof Error ? error.name : "unknown",
    });
  }
}

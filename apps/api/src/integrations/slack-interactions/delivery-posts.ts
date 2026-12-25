import type { SessionEvent } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import { type SlackInteraction, resolveSlackInstallationRoute } from "@opengeni/db";
import { SlackBotOperationConflictError } from "../slack-bot/api";
import { type SlackMessageBlock } from "../slack-bot/messages";
import { type createOpenGeniSlackBotInteractionClient } from "../slack-bot/create-client";
import {
  type SlackObjectLinkUrl,
  slackMrkdwnFromMarkdown,
  slackMrkdwnKeepingClaudeCiteTags,
  slackMrkdwnKeepingObjectLinks,
  slackMrkdwnKeepingProviderTracking,
  slackObjectLinkUrl,
} from "../slack-mrkdwn";
import { slackPostSeed, withWorkspaceLine } from "./start-message";
import { deterministicUuid } from "../../deterministic-uuid";
import { boundedOutput, slackMessageWorkspaceLabel } from "./text";

/**
 * The installation tenancy that owns this interaction's Slack credential.
 *
 * `slack_interactions.connection_id` deliberately has no composite
 * `(workspace_id, connection_id)` foreign key, so a routed interaction may point
 * at the installation's connection from another workspace.
 *
 * A binding that does not resolve, or that now names a different connection, is
 * NOT turned into a new delivery precondition: this code previously used the
 * interaction's own tenancy unconditionally, so falling back to it keeps every
 * delivery that used to succeed succeeding. The fallback cannot post from the
 * wrong workspace either, because `claimSlackBotPostOperation` selects the
 * connection under the tenancy it is given and fails when it does not own it.
 */
export async function resolveSlackDeliveryHome(
  deps: ApiRouteDeps,
  interaction: Pick<SlackInteraction, "accountId" | "workspaceId" | "connectionId" | "slackTeamId">,
): Promise<{ accountId: string; workspaceId: string }> {
  const installation = await resolveSlackInstallationRoute(deps.db, interaction.slackTeamId);
  return installation && installation.connectionId === interaction.connectionId
    ? { accountId: installation.accountId, workspaceId: installation.workspaceId }
    : { accountId: interaction.accountId, workspaceId: interaction.workspaceId };
}

const SLACK_AGENT_AUTHORED_DELIVERY_KINDS: ReadonlySet<string> = new Set([
  "progress",
  "reply",
  "final",
]);

export async function postDelivery(
  client: Awaited<ReturnType<typeof createOpenGeniSlackBotInteractionClient>>,
  interaction: SlackInteraction,
  event: SessionEvent,
  text: string,
  kind: string,
  operationId = deterministicUuid(
    slackPostSeed(interaction, `slack-delivery:${interaction.id}:${event.sequence}:${kind}`),
  ),
  blocks?: SlackMessageBlock[],
  options: { acceptChangedContent?: boolean } = {},
) {
  // The agent's own words post under a bot chat's name and avatar; system
  // notices (approvals, limits, failures) stay the app's.
  const identity = SLACK_AGENT_AUTHORED_DELIVERY_KINDS.has(kind)
    ? await client.sessionIdentity(interaction.workspaceId, interaction.sessionId)
    : undefined;
  const post = async (label: string | null) => {
    const rendered = withWorkspaceLine(label, boundedOutput(text), blocks);
    await client.postMessage({
      operationId,
      channelId: interaction.slackChannelId,
      threadTimestamp: interaction.slackThreadTs,
      text: rendered.text,
      ...(rendered.blocks ? { blocks: rendered.blocks } : {}),
      ...options,
      ...(identity ? { identity } : {}),
    });
  };
  const label = slackMessageWorkspaceLabel(interaction);
  try {
    await post(label);
  } catch (error) {
    // Progress posts keep a durable random operation id that `slackPostSeed`
    // does not version. During a rolling deploy an older image may already have
    // bound one to the bytes with the workspace line. The ledger reports that
    // from its claim, before any Slack write, so one retry with those bytes
    // under the same id is safe and keeps the delivery from wedging.
    if (
      label !== null ||
      !interaction.routedWorkspaceLabel ||
      !(error instanceof SlackBotOperationConflictError)
    ) {
      throw error;
    }
    await post(interaction.routedWorkspaceLabel);
  }
}

/**
 * Deliver model-authored text in Slack's own formatting.
 *
 * Agents write Markdown for the Opengeni console; `slackMrkdwnFromMarkdown`
 * rewrites it for Slack at this sink only, so stored events and history keep
 * the exact text. Pass every model-authored part of the message through
 * `format`, and nothing else: fixed prose, mentions, and cards are already
 * Slack syntax.
 *
 * The post and update ledgers bind an operation id to a digest over the exact
 * bytes, and an operation an earlier release already bound to other bytes (a
 * claimed-but-unposted row, a response-loss retry, or a page replayed across
 * the deploy) must keep them, or every retry would conflict and wedge the
 * interaction. Earlier releases sent the unformatted bytes, then the
 * formatting from before Claude citation tags were rewritten, then the
 * formatting from before source links lost hosted-search tracking, then the
 * formatting from before Opengeni object links and tables were rewritten. The ledger
 * reports a conflict from its durable claim, before any Slack write, so
 * retrying with each earlier rendering that differs under the same operation
 * id is safe. The id itself never changes: action handles and the post lookups
 * keyed on it stay exact, and a new operation always carries the current
 * formatting.
 *
 * `objectLinkUrl` opens the session's `artifact:` and `session:` links in the
 * console (`slackModelTextLinks`).
 */
export async function deliverSlackModelText(
  objectLinkUrl: SlackObjectLinkUrl,
  deliver: (format: (text: string) => string) => Promise<unknown>,
): Promise<void> {
  const renderings = slackModelTextRenderings(objectLinkUrl);
  const texts: string[] = [];
  let attempt = 0;
  for (;;) {
    const render = renderings[attempt]!;
    try {
      await deliver((text) => {
        if (attempt === 0) texts.push(text);
        return render(text);
      });
      return;
    } catch (error) {
      if (!(error instanceof SlackBotOperationConflictError)) throw error;
      // The next rendering that gives any of these texts bytes no earlier
      // attempt sent; one that sends the same bytes would conflict the same way.
      const next = renderings.findIndex(
        (candidate, index) =>
          index > attempt &&
          texts.some((text) =>
            renderings.slice(0, index).every((earlier) => earlier(text) !== candidate(text)),
          ),
      );
      if (next < 0) throw error;
      attempt = next;
    }
  }
}

/** Current Slack formatting first, then each rendering an earlier release used. */
function slackModelTextRenderings(
  objectLinkUrl: SlackObjectLinkUrl,
): readonly ((text: string) => string)[] {
  return [
    (text) => slackMrkdwnFromMarkdown(text, objectLinkUrl),
    slackMrkdwnKeepingObjectLinks,
    slackMrkdwnKeepingProviderTracking,
    slackMrkdwnKeepingClaudeCiteTags,
    (text) => text,
  ];
}

/** Console addresses for the Opengeni object links in this interaction's session. */
export function slackModelTextLinks(
  deps: ApiRouteDeps,
  interaction: Pick<SlackInteraction, "workspaceId" | "sessionId">,
): SlackObjectLinkUrl {
  if (!interaction.sessionId) return () => null;
  return slackObjectLinkUrl({
    baseUrl: deps.settings.webBaseUrl ?? deps.settings.publicBaseUrl,
    workspaceId: interaction.workspaceId,
    sessionId: interaction.sessionId,
  });
}

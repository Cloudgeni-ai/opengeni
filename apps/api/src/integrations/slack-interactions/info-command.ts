import { slackAgentCallText } from "@opengeni/contracts";
import { type ApiRouteDeps, hasPermission } from "@opengeni/core";
import {
  type SlackAgentRecord,
  type SlackInstallationRoute,
  getSlackBotUserLink,
  getWorkspace,
  getWorkspaceGrant,
  listNamedSubjectSlackRoutableWorkspaces,
} from "@opengeni/db";
import {
  type LoadedSlackAgents,
  NO_SLACK_AGENTS,
  loadSlackAgentsForConnection,
} from "../slack-agents";
import { escapeSlackMrkdwn } from "../slack-app-home";
import type { SlackMessageBlock } from "../slack-bot/messages";
import type { NormalizedSlackInteraction } from "./events";
import { linkUrl, slackAutomationsUrl, slackWorkspaceUrl } from "./links";
import { slackTaskFirstPartyMcpTools } from "./session-policy";

export function isSlackInfoCommand(text: string): boolean {
  return text.trim().toLowerCase() === "info";
}

type SlackSlashResponse = {
  response_type: "ephemeral";
  text: string;
  unfurl_links: false;
  unfurl_media: false;
  blocks?: SlackMessageBlock[];
};

/**
 * The ephemeral `<command> info` card.
 *
 * It is a projection of what the caller can already do, not an action: no
 * session, no durable inbox row, no provider post. It re-proves the exact
 * Slack identity link plus live workspace grants before any
 * workspace-identifying text is echoed, so an unlinked or access-revoked
 * identity receives the ordinary connect view instead.
 */
export async function slackInfoCommandResponse(
  deps: ApiRouteDeps,
  installation: SlackInstallationRoute,
  entry: NormalizedSlackInteraction,
): Promise<SlackSlashResponse> {
  const identity = {
    workspaceId: installation.workspaceId,
    connectionId: installation.connectionId,
    slackTeamId: entry.slackTeamId,
    slackUserId: entry.slackUserId,
  };
  const link = await getSlackBotUserLink(
    deps.db,
    installation.workspaceId,
    installation.connectionId,
    entry.slackUserId,
  );
  const grant = link
    ? await getWorkspaceGrant(deps.db, link.subjectId, installation.workspaceId, {
        principalKind: "human_session",
      })
    : null;
  if (
    !grant ||
    grant.accountId !== installation.accountId ||
    !hasPermission(grant.permissions, "sessions:read")
  ) {
    return ephemeralSlackResponse(
      link
        ? `Your Slack identity is linked, but it does not currently have access to this Opengeni workspace. Request access: ${linkUrl(deps, identity)}. No session was created.`
        : `Link your Slack identity to Opengeni before starting work: ${linkUrl(deps, identity)}. No session was created.`,
    );
  }
  const workspace = await getWorkspace(deps.db, installation.workspaceId);
  const command = deps.settings.slackCommand;
  const botMention = slackBotMention(installation.botUserId);
  // Every line is gated on the grant that actually authorizes it, so the card
  // stays a projection of what this caller can do rather than a generic manual.
  const canControl = hasPermission(grant.permissions, "sessions:control");
  const canCreate = hasPermission(grant.permissions, "sessions:create");
  const canSchedule = hasPermission(grant.permissions, "scheduled_tasks:manage");
  const schedules = canSchedule ? slackAutomationsUrl(deps, installation.workspaceId) : null;
  // Asking Opengeni in a task's thread to repeat it needs the scheduling tool in
  // new Slack tasks here, `scheduled_tasks:manage` for the tool, and
  // `sessions:control` for the thread reply itself.
  const agentSchedules =
    canSchedule &&
    canControl &&
    slackTaskFirstPartyMcpTools(deps.settings, workspace?.settings).includes(
      "scheduled_tasks_create",
    );
  const workspaceUrl = slackWorkspaceUrl(deps, installation.workspaceId);
  const workspaceName = (workspace?.name ?? "").trim().slice(0, 120);
  const destination = workspaceName
    ? `the *${escapeSlackMrkdwn(workspaceName)}* workspace`
    : "your Opengeni workspace";
  const lines = [
    "*Working with Opengeni in Slack*",
    "",
    ...(canControl
      ? [
          `• *Continue a task:* mention ${botMention} in its Slack thread. In a direct message with Opengeni, any reply in the thread continues it.`,
          "• *Stop a task:* press *Stop* on its first message, or reply `stop` in its thread.",
        ]
      : []),
    ...(canCreate
      ? [
          `• *Start a new task:* mention ${botMention} in a channel, run \`${command} <task>\`, or send a new top-level direct message.`,
        ]
      : []),
    ...(agentSchedules || schedules
      ? [
          `• *Repeat a task on a schedule:* ${[
            ...(agentSchedules ? ["ask Opengeni in its thread"] : []),
            ...(schedules ? [`open <${schedules}|Automations>`] : []),
          ].join(", or ")}.`,
        ]
      : []),
    `• *Where work lands:* ${destination}${workspaceUrl ? ` (<${workspaceUrl}|open Opengeni>)` : ""}.`,
    ...(await slackInfoAgentLines(deps, installation, grant.subjectId)),
  ];
  const text = lines.join("\n");
  return ephemeralSlackResponse(text, [
    { type: "section", text: { type: "mrkdwn", text } },
  ] as SlackMessageBlock[]);
}

/**
 * The Slack agents a person can ask, as people call them. Empty without
 * workspace routing or without agents, so the card is unchanged then.
 */
export async function usableSlackAgentsFor(
  deps: ApiRouteDeps,
  installation: Pick<SlackInstallationRoute, "accountId" | "workspaceId" | "connectionId">,
  subjectId: string,
): Promise<{ agents: SlackAgentRecord[]; loaded: LoadedSlackAgents }> {
  if (!deps.settings.slackWorkspaceRoutingEnabled) return { agents: [], loaded: NO_SLACK_AGENTS };
  const loaded = await loadSlackAgentsForConnection(
    deps,
    { accountId: installation.accountId, workspaceId: installation.workspaceId },
    installation.connectionId,
  );
  if (loaded.records.length === 0) return { agents: [], loaded };
  const workspaces = await listNamedSubjectSlackRoutableWorkspaces(deps.db, {
    accountId: installation.accountId,
    subjectId,
  });
  const reachable = new Set(workspaces.map((workspace) => workspace.workspaceId));
  return {
    agents: loaded.records.filter((agent) => reachable.has(agent.targetWorkspaceId)),
    loaded,
  };
}

async function slackInfoAgentLines(
  deps: ApiRouteDeps,
  installation: SlackInstallationRoute,
  subjectId: string,
): Promise<string[]> {
  const { agents } = await usableSlackAgentsFor(deps, installation, subjectId);
  if (agents.length === 0) return [];
  return [
    "",
    "*Agents you can ask*",
    ...agents.map(
      (agent) =>
        `• *${escapeSlackMrkdwn(agent.name)}:* ${escapeSlackMrkdwn(agent.description)} \`${escapeSlackMrkdwn(slackAgentCallText(agent.name))}\``,
    ),
  ];
}

function ephemeralSlackResponse(text: string, blocks?: SlackMessageBlock[]): SlackSlashResponse {
  return {
    response_type: "ephemeral",
    text,
    unfurl_links: false,
    unfurl_media: false,
    ...(blocks ? { blocks } : {}),
  };
}

function slackBotMention(botUserId: string | null): string {
  return botUserId && /^[UWB][A-Z0-9]{1,63}$/.test(botUserId) ? `<@${botUserId}>` : "@Opengeni";
}

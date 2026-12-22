import { type SessionAuthorizationListScope, slackAgentCallText } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  hasPermission,
  requireSessionAuthorizationListScope,
} from "@opengeni/core";
import {
  SessionListAccessError,
  type SessionWithoutSkills,
  type SlackAppHomeRefresh,
  type SlackInstallationRoute,
  decodeSessionListCursor,
  getSlackBotUserLink,
  getWorkspaceGrant,
  listSessionsForSubject,
} from "@opengeni/db";
import { sessionAvatarImageUrl } from "../session-avatar-image";
import { buildSlackAppHomeAccessBlocks, buildSlackAppHomeBlocks } from "../slack-app-home";
import { type OpenGeniSlackBotClient } from "../slack-bot/client";
import { SlackBotProviderError } from "../slack-bot/api";
import { createOpenGeniSlackBotInteractionClient } from "../slack-bot/create-client";
import { usableSlackAgentsFor } from "./info-command";
import { slackAppHomeLinkUrl, slackSessionUrl, slackWorkspaceUrl } from "./links";

export async function publishSlackAppHome(
  deps: ApiRouteDeps,
  installation: SlackInstallationRoute,
  refresh: SlackAppHomeRefresh,
  renewLease: () => Promise<void>,
): Promise<void> {
  const link = await getSlackBotUserLink(
    deps.db,
    installation.workspaceId,
    installation.connectionId,
    refresh.slackUserId,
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
    const client = await createOpenGeniSlackBotInteractionClient(deps, {
      accountId: installation.accountId,
      workspaceId: installation.workspaceId,
      connectionId: installation.connectionId,
      subjectId: "service:slack-app-home",
    });
    await publishSlackAppHomeAccessView(
      client,
      refresh,
      renewLease,
      buildSlackAppHomeAccessBlocks({
        title: link ? "Opengeni access needed" : "Connect your Opengeni account",
        message: link
          ? "Your Slack identity is linked, but it does not currently have access to this Opengeni workspace."
          : "Link this Slack identity to see your active tasks, requests, and recent results here.",
        actionLabel: link ? "Request access" : "Connect Opengeni",
        actionUrl: slackAppHomeLinkUrl(
          deps,
          installation,
          refresh.slackTeamId,
          refresh.slackUserId,
        ),
      }),
    );
    return;
  }

  const client = await createOpenGeniSlackBotInteractionClient(deps, {
    accountId: installation.accountId,
    workspaceId: installation.workspaceId,
    connectionId: installation.connectionId,
    subjectId: grant.subjectId,
  });
  // Host session authorization is resolved at publication time, before the
  // database query, so App Home cannot leak rows through a stale broad list.
  const authorizationScope = await requireSessionAuthorizationListScope(deps, grant, "core");
  // App Home shows no Skill folders, so its reads leave them unread.
  const sessions: SessionWithoutSkills[] = [];
  try {
    let cursor: ReturnType<typeof decodeSessionListCursor> | undefined;
    do {
      await renewLease();
      const page = await listSessionsForSubject(
        deps.db,
        installation.workspaceId,
        {
          subjectId: grant.subjectId,
          limit: 500,
          ...(cursor ? { cursor } : {}),
          ...(authorizationScope ? { authorizationScope } : {}),
        },
        "omit",
      );
      if (!cursor) sessions.push(...page.pinned);
      sessions.push(...page.sessions);
      if (!page.nextCursor) break;
      cursor = decodeSessionListCursor(page.nextCursor) ?? undefined;
      if (!cursor) throw new Error("Slack App Home session cursor was invalid");
    } while (cursor);
  } catch (error) {
    if (!(error instanceof SessionListAccessError)) throw error;
    await publishSlackAppHomeAccessView(
      client,
      refresh,
      renewLease,
      buildSlackAppHomeAccessBlocks({
        title: "Opengeni access changed",
        message:
          "Your current Opengeni access could not be verified. Reconnect before tasks are shown here.",
        actionLabel: "Reconnect Opengeni",
        actionUrl: slackAppHomeLinkUrl(
          deps,
          installation,
          refresh.slackTeamId,
          refresh.slackUserId,
        ),
      }),
    );
    return;
  }
  const currentLink = await getSlackBotUserLink(
    deps.db,
    installation.workspaceId,
    installation.connectionId,
    refresh.slackUserId,
  );
  const currentGrant = currentLink
    ? await getWorkspaceGrant(deps.db, currentLink.subjectId, installation.workspaceId, {
        principalKind: "human_session",
      })
    : null;
  if (
    !currentLink ||
    currentLink.subjectId !== grant.subjectId ||
    !currentGrant ||
    currentGrant.accountId !== installation.accountId ||
    !hasPermission(currentGrant.permissions, "sessions:read")
  ) {
    await publishSlackAppHomeAccessView(
      client,
      refresh,
      renewLease,
      buildSlackAppHomeAccessBlocks({
        title: "Opengeni access changed",
        message:
          "Your current Opengeni access could not be verified. Reconnect before tasks are shown here.",
        actionLabel: "Reconnect Opengeni",
        actionUrl: slackAppHomeLinkUrl(
          deps,
          installation,
          refresh.slackTeamId,
          refresh.slackUserId,
        ),
      }),
    );
    return;
  }
  const currentAuthorizationScope = await requireSessionAuthorizationListScope(
    deps,
    currentGrant,
    "core",
  );
  if (
    slackSessionAuthorizationScopeKey(currentAuthorizationScope) !==
    slackSessionAuthorizationScopeKey(authorizationScope)
  ) {
    await publishSlackAppHomeAccessView(
      client,
      refresh,
      renewLease,
      buildSlackAppHomeAccessBlocks({
        title: "Opengeni access changed",
        message:
          "Your current task access changed while this view was loading. Reopen Home to refresh it safely.",
        actionLabel: "Open Opengeni",
        actionUrl: slackWorkspaceUrl(deps, installation.workspaceId),
      }),
    );
    return;
  }
  if (!refresh.providerViewHash) {
    await publishSlackAppHomeAccessView(
      client,
      refresh,
      renewLease,
      buildSlackAppHomeAccessBlocks({
        title: "Refresh Opengeni Home",
        message:
          "Reopen Home to refresh your tasks safely. Opengeni does not publish task data without Slack's current view version.",
        actionLabel: "Open Opengeni",
        actionUrl: slackWorkspaceUrl(deps, installation.workspaceId),
      }),
    );
    return;
  }
  const homeAgents = (await usableSlackAgentsFor(deps, installation, grant.subjectId)).agents.map(
    (agent) => ({
      id: agent.id,
      name: agent.name,
      description: agent.description,
      call: slackAgentCallText(agent.name),
      iconUrl:
        deps.settings.publicBaseUrl && deps.settings.slackSigningSecret
          ? sessionAvatarImageUrl(deps.settings.publicBaseUrl, deps.settings.slackSigningSecret, {
              workspaceId: agent.targetWorkspaceId,
              avatar: agent.avatar,
            })
          : null,
    }),
  );
  await renewLease();
  await client.publishHomeView({
    userId: refresh.slackUserId,
    hash: refresh.providerViewHash,
    blocks: buildSlackAppHomeBlocks({
      sessions,
      workspaceUrl: slackWorkspaceUrl(deps, installation.workspaceId),
      sessionUrl: (sessionId) => slackSessionUrl(deps, installation.workspaceId, sessionId),
      ...(homeAgents.length > 0 ? { agents: homeAgents } : {}),
    }),
  });
}

async function publishSlackAppHomeAccessView(
  client: OpenGeniSlackBotClient,
  refresh: SlackAppHomeRefresh,
  renewLease: () => Promise<void>,
  blocks: ReturnType<typeof buildSlackAppHomeAccessBlocks>,
): Promise<void> {
  try {
    await renewLease();
    await client.publishHomeView({
      userId: refresh.slackUserId,
      hash: refresh.providerViewHash,
      blocks,
    });
  } catch (error) {
    if (!(error instanceof SlackBotProviderError) || error.code !== "hash_conflict") throw error;
    // Access views contain no task data. If an older authorized publication
    // advanced Slack's optimistic-concurrency hash, replace it fail-closed
    // rather than dropping the newer clearing obligation.
    await renewLease();
    await client.publishHomeView({
      userId: refresh.slackUserId,
      blocks,
    });
  }
}

function slackSessionAuthorizationScopeKey(scope: SessionAuthorizationListScope | null): string {
  if (scope === null) return "standalone";
  if (scope.kind === "all") return "all";
  return JSON.stringify({
    kind: scope.kind,
    rootSessionIds: [...scope.rootSessionIds].sort(),
    sessionIds: [...scope.sessionIds].sort(),
  });
}

import {
  ApproveSlackUserLinkAccessRequest,
  ListSlackUserLinkAccessRequestsResponse,
  PrepareSlackUserLinkAccessRequest,
  SlackChannelRouteListResponse,
  SlackReactionChannelListResponse,
  SlackUserLinkAccessMutationRequest,
  SlackUserLinkAccessRequest,
  UpdateSlackChannelRoutesRequest,
  hasOpenGeniSlackReactionScope,
  resolveWorkspaceSlackReactionSummonSettings,
} from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import {
  type ApiRouteDeps,
  hasPermission,
  recordSlackEvent,
  releaseAdmissionBlocksAfterAccessChange,
  requireAccessContext,
  requireAccessGrant,
  requireWorkspaceMemberManagementAuthority,
} from "@opengeni/core";
import {
  type SlackInstallationRoute,
  SlackUserLinkAccessPersistenceError,
  approveSlackUserLinkAccessRequest,
  cancelSlackUserLinkAccessRequest,
  completeSlackUserLinkAccessIfGranted,
  deleteSlackBotUserLink,
  deleteSlackChannelRoute,
  denySlackUserLinkAccessRequest,
  enqueueSlackAppHomeRefresh,
  enqueueSlackInteractionInbox,
  getConnectionMetadata,
  getWorkspace,
  listPendingSlackUserLinkAccessRequests,
  listSlackAgentsForConnection,
  listSlackChannelRoutes,
  listSlackInstallationBindings,
  namedSubjectPersonalWorkspaceId,
  prepareSlackUserLinkAccessRequest,
  requestSlackUserLinkWorkspaceAccess,
  resolveSlackInstallationRoute,
  resolveSlackTargetAuthority,
  slackUserLinkAccessRequestTeam,
  upsertSlackChannelRoute,
} from "@opengeni/db";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { createHash } from "node:crypto";
import { parseRequestJson } from "../../http/request-body";
import { handleSlackAgentUpdateAction, isSlackAgentUpdateAction } from "../slack-agent-updates";
import {
  isSlackAppHomeLinkAction,
  slackAppHomeAskAction,
  slackAppHomeOpenedEvent,
} from "../slack-app-home";
import {
  type SlackAskHelpers,
  handleSlackAskSubmission,
  openSlackAskFormForCommand,
  openSlackAskFormForShortcut,
  openSlackAskFormFromHome,
} from "../slack-ask";
import { SlackBotProviderError } from "../slack-bot/api";
import { createOpenGeniSlackBotInteractionClient } from "../slack-bot/create-client";
import { permanentSlackDeliveryError } from "./errors";
import {
  type NormalizedSlackInteraction,
  normalizedBlockActionInteraction,
  slackEventInboxEntry,
  slackReactionInboxEntry,
  verifySlackRequestSignature,
} from "./events";
import { slackChannelType } from "./channel-type";
import { handleSlackDirectMessage } from "./direct-messages";
import { isSlackInfoCommand, slackInfoCommandResponse, usableSlackAgentsFor } from "./info-command";
import { linkUrl } from "./links";
import { boundedString, boundedText, record } from "./text";
import {
  type SlackLinkTargetInstallation,
  resolveSlackLinkTargetInstallation,
  slackUserLinkOffer,
  verifySlackUserLinkToken,
} from "./user-links";

export const SLACK_INTERACTION_MAX_BODY_BYTES = 256 * 1024;

/** The installation a stored link request belongs to, from its own Slack team. */
async function slackLinkRequestInstallation(
  deps: ApiRouteDeps,
  workspaceId: string,
  requestId: string,
): Promise<{ installation: SlackLinkTargetInstallation; slackUserId: string } | null> {
  const team = await slackUserLinkAccessRequestTeam(deps.db, { workspaceId, requestId });
  if (!team) return null;
  const installation = await resolveSlackLinkTargetInstallation(deps, team, workspaceId);
  return installation ? { installation, slackUserId: team.slackUserId } : null;
}

export function registerSlackInteractionRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.post("/v1/integrations/slack/events", async (c) => {
    const signed = await readSignedSlackRequest(c, deps);
    const payload = parseJsonObject(signed.rawBody);
    if (payload.type === "url_verification") {
      const challenge = boundedString(payload.challenge, 512);
      if (!challenge) throw new HTTPException(400, { message: "invalid Slack challenge" });
      return c.json({ challenge });
    }
    const teamId = boundedString(payload.team_id, 64);
    if (!teamId) throw new HTTPException(400, { message: "invalid Slack event" });
    const installation = await resolveSlackInstallationRoute(deps.db, teamId);
    // Direct messages between people reach this address too, for those who
    // connected their own account ("Slack (your DMs)"). They are settled here,
    // so nothing below ever sees a conversation the bot isn't in.
    const directMessage = await handleSlackDirectMessage(deps, payload, installation);
    if (directMessage === "done") return c.json({ ok: true });
    if (directMessage === "resend") return c.json({ error: "temporarily unavailable" }, 503);
    if (!installation)
      throw new HTTPException(403, {
        message: "Slack installation unavailable",
      });
    // The Slack event sources of the bot's home workspace and of the
    // workspaces its organization shares it with record channel activity for
    // automations. Conversations below never depend on them, and Slack's
    // acknowledgement never waits on the shared workspaces' deliveries.
    let resend = false;
    try {
      const recorded = await recordSlackEvent({
        db: deps.db,
        settings: deps.settings,
        accountId: installation.accountId,
        workspaceId: installation.workspaceId,
        connectionId: installation.connectionId,
        teamId,
        body: signed.rawBytes,
        channelType: (channelId) => slackChannelType(deps, installation, channelId),
      });
      void recorded.shared;
      resend = recorded.resend;
    } catch (error) {
      console.error("[slack-interactions] recording the Slack event failed", {
        workspaceId: installation.workspaceId,
        error: errorMessage(error),
      });
    }
    // Everything below still runs when recording failed for a moment, and is
    // keyed by Slack's event id like the recording is, so sending the callback
    // again only fills in what is missing.
    const acknowledge = () =>
      resend ? c.json({ error: "temporarily unavailable" }, 503) : c.json({ ok: true });
    const event = record(payload.event);
    const appHomeEvent = slackAppHomeOpenedEvent(payload);
    if (appHomeEvent) {
      await enqueueSlackAppHomeRefresh(deps.db, {
        accountId: installation.accountId,
        workspaceId: installation.workspaceId,
        connectionId: installation.connectionId,
        slackTeamId: appHomeEvent.slackTeamId,
        slackUserId: appHomeEvent.slackUserId,
        providerEventId: appHomeEvent.eventId,
        providerViewHash: appHomeEvent.viewHash,
      });
      return acknowledge();
    }
    if (event?.type === "reaction_added") {
      const [workspace, connection] = await Promise.all([
        getWorkspace(deps.db, installation.workspaceId),
        getConnectionMetadata(deps.db, installation.workspaceId, installation.connectionId, null),
      ]);
      if (!workspace || !connection || !hasOpenGeniSlackReactionScope(connection.grantedScopes)) {
        return acknowledge();
      }
      const reactionEntry = slackReactionInboxEntry(
        payload,
        installation,
        resolveWorkspaceSlackReactionSummonSettings(workspace.settings),
      );
      if (reactionEntry) {
        await enqueueNormalizedSlackInteraction(deps, installation, reactionEntry);
      }
      return acknowledge();
    }
    const entry = slackEventInboxEntry(payload, installation);
    if (entry) await enqueueNormalizedSlackInteraction(deps, installation, entry);
    return acknowledge();
  });

  app.post("/v1/integrations/slack/commands", async (c) => {
    const signed = await readSignedSlackRequest(c, deps);
    const form = new URLSearchParams(signed.rawBody);
    if (form.get("command") !== deps.settings.slackCommand) {
      throw new HTTPException(400, { message: "invalid Slack command" });
    }
    const entry = normalizedFormInteraction(form, "slash_command", { allowEmptyText: true });
    const installation = await resolveSlackInstallationRoute(deps.db, entry.slackTeamId);
    if (!installation)
      throw new HTTPException(403, {
        message: "Slack installation unavailable",
      });
    // The bare command opens the Ask form when the installation has agents,
    // using the command's own trigger. Otherwise, or when Slack refuses the
    // modal, it answers like `info`.
    if (
      entry.text.trim().length === 0 &&
      (await openSlackAskFormForCommand(
        deps,
        installation,
        {
          triggerId: entry.providerEventId.slice("command:".length),
          slackTeamId: entry.slackTeamId,
          slackUserId: entry.slackUserId,
          slackChannelId: entry.slackChannelId,
        },
        slackAskHelpers(deps),
      ))
    ) {
      return c.body(null, 200);
    }
    // `<command> info` is a read-only ephemeral explainer. It never reaches the
    // durable inbox, never verifies channel membership, and never creates a
    // session, so it is safe anywhere the command is available. The bare
    // command has no task to start, so it answers the same way.
    if (entry.text.trim().length === 0 || isSlackInfoCommand(entry.text)) {
      return c.json(await slackInfoCommandResponse(deps, installation, entry));
    }
    const client = await createOpenGeniSlackBotInteractionClient(deps, {
      accountId: installation.accountId,
      workspaceId: installation.workspaceId,
      connectionId: installation.connectionId,
      subjectId: "service:slack-interaction",
    });
    try {
      await client.verifyChannelAccess(entry.slackChannelId);
    } catch (error) {
      if (error instanceof SlackBotProviderError && error.code === "not_in_channel") {
        return c.text(
          "Opengeni is not a member of this channel. Add @Opengeni, then run /opengeni again.",
          200,
        );
      }
      // Slash commands are not replayed through the Events API. A transient
      // membership preflight failure must therefore fall through to the
      // durable inbox, whose normal claim/backoff path retries the same task.
      // Permanent provider/local failures remain an honest request failure.
      if (!(error instanceof SlackBotProviderError) || permanentSlackDeliveryError(error)) {
        throw error;
      }
    }
    await enqueueNormalizedSlackInteraction(deps, installation, entry);
    return c.text("Opengeni accepted this task and will reply in a thread.", 200);
  });

  app.post("/v1/integrations/slack/interactions", async (c) => {
    const signed = await readSignedSlackRequest(c, deps);
    const form = new URLSearchParams(signed.rawBody);
    const payload = parseJsonObject(form.get("payload") ?? "");
    if (payload.type === "view_submission") {
      const answer = await handleSlackAskSubmission(deps, payload, slackAskHelpers(deps));
      if (!answer) throw new HTTPException(400, { message: "unsupported Slack interaction" });
      return c.json(answer);
    }
    if (payload.type === "block_actions") {
      if (isSlackAppHomeLinkAction(payload)) return c.json({ ok: true });
      const homeAsk = slackAppHomeAskAction(payload);
      if (homeAsk) {
        await openSlackAskFormFromHome(deps, homeAsk, slackAskHelpers(deps));
        return c.json({ ok: true });
      }
      if (isSlackAgentUpdateAction(payload)) {
        return c.json(await handleSlackAgentUpdateAction(deps, payload));
      }
      const entry = normalizedBlockActionInteraction(payload);
      const installation = await resolveSlackInstallationRoute(deps.db, entry.slackTeamId);
      if (!installation) {
        throw new HTTPException(403, { message: "Slack installation unavailable" });
      }
      await enqueueNormalizedSlackInteraction(deps, installation, entry);
      return c.json({ ok: true });
    }
    if (payload.type !== "message_action") {
      throw new HTTPException(400, {
        message: "unsupported Slack interaction",
      });
    }
    const team = record(payload.team);
    const user = record(payload.user);
    const channel = record(payload.channel);
    const message = record(payload.message);
    const triggerId = boundedString(payload.trigger_id, 256);
    const teamId = boundedString(team?.id, 64);
    const userId = boundedString(user?.id, 64);
    const channelId = boundedString(channel?.id, 64);
    const messageTs = boundedString(message?.ts, 64);
    const threadTs = boundedString(message?.thread_ts, 64);
    const text = boundedText(message?.text);
    if (!triggerId || !teamId || !userId || !channelId || !messageTs || !text) {
      throw new HTTPException(400, {
        message: "invalid Slack message shortcut",
      });
    }
    const installation = await resolveSlackInstallationRoute(deps.db, teamId);
    if (!installation)
      throw new HTTPException(403, {
        message: "Slack installation unavailable",
      });
    // With agents, the shortcut opens the Ask form on this message; its
    // submission queues this same request with the chosen agent. Without
    // agents, or if Slack refuses the modal, it is queued right away as before.
    if (
      await openSlackAskFormForShortcut(
        deps,
        installation,
        {
          triggerId,
          providerEventId: `shortcut:${triggerId}`,
          slackTeamId: teamId,
          slackUserId: userId,
          slackChannelId: channelId,
          slackMessageTs: messageTs,
          slackThreadTs: threadTs,
          text,
        },
        slackAskHelpers(deps),
      )
    ) {
      return c.json({ ok: true });
    }
    await enqueueNormalizedSlackInteraction(deps, installation, {
      providerEventId: `shortcut:${triggerId}`,
      providerMessageId: `shortcut:${triggerId}`,
      slackTeamId: teamId,
      slackUserId: userId,
      slackChannelId: channelId,
      slackMessageTs: messageTs,
      slackThreadTs: threadTs,
      triggerKind: "message_shortcut",
      text,
      hasFiles: false,
    });
    return c.json({ ok: true });
  });

  app.post("/v1/workspaces/:workspaceId/integrations/slack/user-link-intents", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const context = await requireManagedSlackLinkHuman(c, deps);
    const payload = await parseRequestJson(c, PrepareSlackUserLinkAccessRequest);
    const signingSecret = deps.settings.slackSigningSecret;
    const link = signingSecret ? verifySlackUserLinkToken(signingSecret, payload.linkToken) : null;
    if (!link || link.workspaceId !== workspaceId) {
      throw freshSlackLinkRequired();
    }
    const installation = await resolveSlackLinkTargetInstallation(deps, link, workspaceId);
    if (!installation) {
      throw freshSlackLinkRequired();
    }
    try {
      const prepared = await prepareSlackUserLinkAccessRequest(deps.db, {
        accountId: installation.accountId,
        workspaceId,
        tokenDigest: createHash("sha256").update(payload.linkToken).digest("hex"),
        connectionId: link.connectionId,
        slackTeamId: link.slackTeamId,
        slackUserId: link.slackUserId,
        subjectId: context.subjectId,
        subjectLabel: boundedString(context.subjectLabel, 512),
        expiresAt: new Date(link.expiresAt),
      });
      // Preparing never links: the person confirms which Slack account it is
      // first (`…/link`), whatever access they already have.
      const offer = await slackUserLinkOffer(deps, installation, {
        workspaceId,
        requestId: prepared.id,
        status: prepared.status,
        subjectId: context.subjectId,
        slackUserId: link.slackUserId,
      });
      return c.json(
        SlackUserLinkAccessRequest.parse({
          ...prepared,
          workspaceDisplayName: installation.workspaceName,
          ...offer,
        }),
        201,
      );
    } catch (error) {
      throw slackLinkAccessHttpError(error);
    }
  });

  app.get(
    "/v1/workspaces/:workspaceId/integrations/slack/user-link-intents/:requestId",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const context = await requireManagedSlackLinkHuman(c, deps);
      const requestId = c.req.param("requestId");
      try {
        const current = await completeSlackUserLinkAccessIfGranted(deps.db, {
          workspaceId,
          requestId,
          subjectId: context.subjectId,
        });
        if (!current) throw freshSlackLinkRequired();
        const workspace = await getWorkspace(deps.db, workspaceId);
        const stored =
          current.status === "prepared"
            ? await slackLinkRequestInstallation(deps, workspaceId, requestId)
            : null;
        const offer = stored
          ? await slackUserLinkOffer(deps, stored.installation, {
              workspaceId,
              requestId,
              status: current.status,
              subjectId: context.subjectId,
              slackUserId: stored.slackUserId,
            })
          : {};
        return c.json(
          SlackUserLinkAccessRequest.parse({
            ...current,
            workspaceDisplayName: workspace?.name ?? null,
            ...offer,
          }),
        );
      } catch (error) {
        throw slackLinkAccessHttpError(error);
      }
    },
  );

  /**
   * Link the Slack account after the person confirmed which account it is, at
   * the version they saw. The only way a prepared request links: as someone
   * whose workspace access already allows it, or as a member of the
   * organization without workspace access (which grants nothing else). Anyone
   * else keeps the access request.
   */
  app.post(
    "/v1/workspaces/:workspaceId/integrations/slack/user-link-intents/:requestId/link",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const context = await requireManagedSlackLinkHuman(c, deps);
      const payload = await parseRequestJson(c, SlackUserLinkAccessMutationRequest);
      const requestId = c.req.param("requestId");
      try {
        const stored = await slackLinkRequestInstallation(deps, workspaceId, requestId);
        if (!stored) throw freshSlackLinkRequired();
        const linked = await completeSlackUserLinkAccessIfGranted(deps.db, {
          workspaceId,
          requestId,
          subjectId: context.subjectId,
          identityHome: stored.installation.identityHome,
          confirmed: { expectedVersion: payload.expectedVersion },
        });
        if (!linked) throw freshSlackLinkRequired();
        // Expired, cancelled or already decided: only a fresh link can link now.
        if (!["completed", "prepared", "pending"].includes(linked.status)) {
          throw freshSlackLinkRequired();
        }
        if (linked.status !== "completed") {
          throw new HTTPException(403, {
            message: "Only members of this organization can link without workspace access.",
          });
        }
        return c.json(
          SlackUserLinkAccessRequest.parse({
            ...linked,
            workspaceDisplayName: stored.installation.workspaceName,
          }),
        );
      } catch (error) {
        throw slackLinkAccessHttpError(error);
      }
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/integrations/slack/user-link-intents/:requestId/request-access",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const context = await requireManagedSlackLinkHuman(c, deps);
      const payload = await parseRequestJson(c, SlackUserLinkAccessMutationRequest);
      try {
        const request = await requestSlackUserLinkWorkspaceAccess(deps.db, {
          workspaceId,
          requestId: c.req.param("requestId"),
          actorSubjectId: context.subjectId,
          ...payload,
        });
        const workspace = await getWorkspace(deps.db, workspaceId);
        return c.json(
          SlackUserLinkAccessRequest.parse({
            ...request,
            workspaceDisplayName: workspace?.name ?? null,
          }),
        );
      } catch (error) {
        throw slackLinkAccessHttpError(error);
      }
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/integrations/slack/user-link-intents/:requestId/cancel",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const context = await requireManagedSlackLinkHuman(c, deps);
      const payload = await parseRequestJson(c, SlackUserLinkAccessMutationRequest);
      try {
        const request = await cancelSlackUserLinkAccessRequest(deps.db, {
          workspaceId,
          requestId: c.req.param("requestId"),
          actorSubjectId: context.subjectId,
          ...payload,
        });
        const workspace = await getWorkspace(deps.db, workspaceId);
        return c.json(
          SlackUserLinkAccessRequest.parse({
            ...request,
            workspaceDisplayName: workspace?.name ?? null,
          }),
        );
      } catch (error) {
        throw slackLinkAccessHttpError(error);
      }
    },
  );

  // Requests to join are part of managing the workspace's people: the same
  // authority as the Members routes, organization owners and admins included.
  app.get("/v1/workspaces/:workspaceId/members/access-requests/slack", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireWorkspaceMemberManagementAuthority(c, deps, workspaceId, "members:manage");
    const workspace = await getWorkspace(deps.db, workspaceId);
    const requests = await listPendingSlackUserLinkAccessRequests(deps.db, workspaceId);
    return c.json(
      ListSlackUserLinkAccessRequestsResponse.parse({
        requests: requests.map((request) => ({
          ...request,
          workspaceDisplayName: workspace?.name ?? null,
        })),
      }),
    );
  });

  app.post(
    "/v1/workspaces/:workspaceId/members/access-requests/slack/:requestId/approve",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const { grant } = await requireWorkspaceMemberManagementAuthority(
        c,
        deps,
        workspaceId,
        "members:manage",
      );
      const payload = await parseRequestJson(c, ApproveSlackUserLinkAccessRequest);
      // The identity link belongs to the installation, which for a routed
      // request is a different workspace from the one being granted. The
      // request row names its Slack team, so the binding resolves from it.
      const requestId = c.req.param("requestId");
      const requestTeam = await slackUserLinkAccessRequestTeam(deps.db, {
        workspaceId,
        requestId,
      });
      const installation = requestTeam
        ? await resolveSlackInstallationRoute(deps.db, requestTeam.slackTeamId)
        : null;
      try {
        const request = await approveSlackUserLinkAccessRequest(deps.db, {
          workspaceId,
          requestId,
          actorSubjectId: grant.subjectId,
          expectedVersion: payload.expectedVersion,
          idempotencyKey: payload.idempotencyKey,
          permissions: payload.permissions,
          ...(installation
            ? {
                identityHome: {
                  accountId: installation.accountId,
                  workspaceId: installation.workspaceId,
                },
              }
            : {}),
          ...(payload.role !== undefined ? { role: payload.role } : {}),
        });
        // The new membership may be what that person's saved messages wait for.
        await releaseAdmissionBlocksAfterAccessChange(
          {
            db: deps.db,
            requestSessionWorkflowWakeDispatch: () =>
              deps.workflowClient.requestSessionWorkflowWakeDispatch(),
          },
          { accountId: grant.accountId, workspaceId, change: "membership" },
        );
        const workspace = await getWorkspace(deps.db, workspaceId);
        return c.json(
          SlackUserLinkAccessRequest.parse({
            ...request,
            workspaceDisplayName: workspace?.name ?? null,
          }),
        );
      } catch (error) {
        throw slackLinkAccessHttpError(error);
      }
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/members/access-requests/slack/:requestId/deny",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const { grant } = await requireWorkspaceMemberManagementAuthority(
        c,
        deps,
        workspaceId,
        "members:manage",
      );
      const payload = await parseRequestJson(c, SlackUserLinkAccessMutationRequest);
      try {
        const request = await denySlackUserLinkAccessRequest(deps.db, {
          workspaceId,
          requestId: c.req.param("requestId"),
          actorSubjectId: grant.subjectId,
          ...payload,
        });
        const workspace = await getWorkspace(deps.db, workspaceId);
        return c.json(
          SlackUserLinkAccessRequest.parse({
            ...request,
            workspaceDisplayName: workspace?.name ?? null,
          }),
        );
      } catch (error) {
        throw slackLinkAccessHttpError(error);
      }
    },
  );

  app.delete(
    "/v1/workspaces/:workspaceId/integrations/slack/user-links/:slackUserId",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      await requireAccessGrant(c, deps, workspaceId, "connections:write");
      const connectionId = boundedString(c.req.query("connectionId"), 64);
      if (!connectionId) throw new HTTPException(400, { message: "connectionId is required" });
      return c.json({
        deleted: await deleteSlackBotUserLink(
          deps.db,
          workspaceId,
          connectionId,
          c.req.param("slackUserId"),
        ),
      });
    },
  );

  app.get("/v1/workspaces/:workspaceId/integrations/slack/channel-routes", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    // Same gate as the reaction-channel allowlist beside it. The response names
    // workspaces across the organization, including ones the reader may hold no
    // grant in, so it is not an ordinary connections read.
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:admin");
    const connectionId = boundedString(c.req.query("connectionId"), 64);
    if (!connectionId) throw new HTTPException(400, { message: "connectionId is required" });
    const routes = await listSlackChannelRoutes(
      deps.db,
      { accountId: grant.accountId, workspaceId },
      { connectionId },
    );
    const agentNames = new Map(
      routes.some((route) => route.slackAgentId)
        ? (
            await listSlackAgentsForConnection(
              deps.db,
              { accountId: grant.accountId, workspaceId },
              { connectionId },
            )
          ).map((agent) => [agent.id, agent.name] as const)
        : [],
    );
    // Names are resolved once per distinct target rather than per route.
    const names = new Map<string, string | null>();
    for (const route of routes) {
      if (names.has(route.targetWorkspaceId)) continue;
      names.set(
        route.targetWorkspaceId,
        (await getWorkspace(deps.db, route.targetWorkspaceId))?.name ?? null,
      );
    }
    return c.json(
      SlackChannelRouteListResponse.parse({
        routingEnabled: deps.settings.slackWorkspaceRoutingEnabled,
        routes: routes.map((route) => ({
          slackChannelId: route.slackChannelId,
          targetWorkspaceId: route.targetWorkspaceId,
          targetWorkspaceName: names.get(route.targetWorkspaceId) ?? null,
          slackAgentId: route.slackAgentId,
          slackAgentName: route.slackAgentId ? (agentNames.get(route.slackAgentId) ?? null) : null,
          source: route.source,
          updatedAt: route.updatedAt.toISOString(),
        })),
      }),
    );
  });

  app.put("/v1/workspaces/:workspaceId/integrations/slack/channel-routes", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    // Same gate as the reaction-channel allowlist this sits beside: pointing a
    // channel somewhere is an installation-administration act.
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:admin");
    const payload = await parseRequestJson(c, UpdateSlackChannelRoutesRequest);
    const home = { accountId: grant.accountId, workspaceId };
    const installation = await listSlackInstallationBindings(deps.db, home);
    const binding = installation.find(
      (candidate) => candidate.connectionId === payload.connectionId,
    );
    // The connection must be this workspace's own installation, and the route
    // rows carry its team id, so a missing binding is a refusal rather than a
    // row written with an empty team the column's own bound would reject.
    if (!binding) {
      throw new HTTPException(404, { message: "Slack installation not found" });
    }
    // Authorize EVERY target before writing anything. Applying routes one at a
    // time means a refusal partway through would otherwise leave some channels
    // moved and the rest not, behind an error that says the save failed.
    //
    // An admin may only point a channel at a workspace they could start work in
    // themselves, and only inside this organization. The table's own CHECK
    // enforces the second half; this refuses before writing rather than
    // surfacing a constraint error.
    // A channel may never be pointed at a personal workspace. The routing
    // resolver already refuses to treat one as a candidate in a channel, and
    // this is the same rule at the write boundary, where a durable route would
    // otherwise smuggle it back in: every message in that channel would land
    // somewhere nobody else in the channel can see.
    //
    // Only the caller's OWN personal workspace has to be excluded, and that is
    // the whole rule rather than a partial one, because no other person's can
    // reach this loop. `resolveSlackTargetAuthority` admits exactly two shapes:
    // a `workspace_memberships` row this subject holds, or this subject's own
    // personal-workspace pointer. There is no account-admin union, so an
    // administrator does not thereby reach anyone else's personal workspace.
    //
    // A personal workspace's only membership row is its owner's (migrations
    // 1159 and 1231 refuse every other one), and that owner is this caller.
    const callerPersonalWorkspaceId = await namedSubjectPersonalWorkspaceId(deps.db, {
      accountId: grant.accountId,
      subjectId: grant.subjectId,
    });
    // A channel answered by a Slack agent names that agent and its workspace;
    // both must agree, and the agent must belong to this installation.
    const routedAgents = payload.routes.some((route) => route.slackAgentId)
      ? await listSlackAgentsForConnection(deps.db, home, { connectionId: payload.connectionId })
      : [];
    for (const route of payload.routes) {
      if (!route.slackAgentId) continue;
      const agent = routedAgents.find((candidate) => candidate.id === route.slackAgentId);
      if (!agent || agent.targetWorkspaceId !== route.targetWorkspaceId) {
        throw new HTTPException(422, {
          message: `the Slack agent chosen for ${route.slackChannelId} does not work in that workspace`,
        });
      }
    }
    for (const route of payload.routes) {
      if (route.targetWorkspaceId === null) continue;
      const authorized = await resolveSlackTargetAuthority(deps.db, {
        subjectId: grant.subjectId,
        targetAccountId: grant.accountId,
        targetWorkspaceId: route.targetWorkspaceId,
      });
      if (!authorized || !hasPermission(authorized.permissions, "sessions:create")) {
        throw new HTTPException(403, {
          message: `you cannot start work in the workspace chosen for ${route.slackChannelId}`,
        });
      }
      if (
        callerPersonalWorkspaceId !== null &&
        route.targetWorkspaceId === callerPersonalWorkspaceId
      ) {
        throw new HTTPException(422, {
          message: `a channel cannot be routed to a personal workspace: work started in ${route.slackChannelId} would be invisible to everyone else in it`,
        });
      }
    }
    for (const route of payload.routes) {
      if (route.targetWorkspaceId === null) {
        await deleteSlackChannelRoute(deps.db, home, {
          connectionId: payload.connectionId,
          slackChannelId: route.slackChannelId,
        });
        continue;
      }
      await upsertSlackChannelRoute(deps.db, home, {
        connectionId: payload.connectionId,
        slackTeamId: binding.slackTeamId,
        slackChannelId: route.slackChannelId,
        targetAccountId: grant.accountId,
        targetWorkspaceId: route.targetWorkspaceId,
        decidedBySubjectId: grant.subjectId,
        decidedBySlackUserId: "admin",
        source: "admin",
        slackAgentId: route.slackAgentId ?? null,
      });
    }
    return c.json({ ok: true });
  });

  app.get("/v1/workspaces/:workspaceId/integrations/slack/reaction-channels", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:admin");
    const connectionId = boundedString(c.req.query("connectionId"), 64);
    if (!connectionId) throw new HTTPException(400, { message: "connectionId is required" });
    const cursor = boundedString(c.req.query("cursor"), 1_024);
    const client = await createOpenGeniSlackBotInteractionClient(deps, {
      accountId: grant.accountId,
      workspaceId,
      connectionId,
      subjectId: grant.subjectId,
    });
    const result = await client.listChannels({
      limit: 200,
      ...(cursor ? { cursor } : {}),
    });
    return c.json(
      SlackReactionChannelListResponse.parse({
        channels: result.channels
          .filter(
            (channel) =>
              channel.isMember &&
              !channel.isArchived &&
              !channel.isShared &&
              !channel.isExternallyShared &&
              !channel.isOrgShared,
          )
          .map((channel) => ({
            id: channel.id,
            name: channel.name,
            isPrivate: channel.isPrivate,
          })),
        nextCursor: result.nextCursor || null,
      }),
    );
  });
}

async function enqueueNormalizedSlackInteraction(
  deps: ApiRouteDeps,
  route: SlackInstallationRoute,
  entry: NormalizedSlackInteraction,
) {
  await enqueueSlackInteractionInbox(deps.db, {
    accountId: route.accountId,
    workspaceId: route.workspaceId,
    connectionId: route.connectionId,
    ...entry,
  });
}

async function readSignedSlackRequest(c: Context, deps: ApiRouteDeps) {
  const signingSecret = deps.settings.slackSigningSecret;
  if (!signingSecret)
    throw new HTTPException(503, {
      message: "Slack interactions are disabled",
    });
  const rawBytes = new Uint8Array(await c.req.raw.arrayBuffer());
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > SLACK_INTERACTION_MAX_BODY_BYTES) {
    throw new HTTPException(rawBytes.byteLength > SLACK_INTERACTION_MAX_BODY_BYTES ? 413 : 400, {
      message: "invalid Slack request body",
    });
  }
  let rawBody: string;
  try {
    rawBody = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
  } catch {
    // Slack signs and sends UTF-8, so this is never a delivery to retry.
    throw new HTTPException(400, { message: "invalid Slack request body" });
  }
  if (
    !verifySlackRequestSignature(
      {
        timestamp: c.req.header("x-slack-request-timestamp") ?? null,
        signature: c.req.header("x-slack-signature") ?? null,
        rawBody,
      },
      signingSecret,
    )
  ) {
    throw new HTTPException(401, { message: "invalid Slack signature" });
  }
  return { rawBody, rawBytes };
}

function normalizedFormInteraction(
  form: URLSearchParams,
  triggerKind: "slash_command",
  options: { allowEmptyText?: boolean } = {},
): NormalizedSlackInteraction {
  const teamId = boundedString(form.get("team_id"), 64);
  const userId = boundedString(form.get("user_id"), 64);
  const channelId = boundedString(form.get("channel_id"), 64);
  const triggerId = boundedString(form.get("trigger_id"), 256);
  // A bare command is answered without a task, so only it may be empty.
  const text =
    boundedText(form.get("text")) ??
    (options.allowEmptyText && (form.get("text") ?? "").trim().length === 0 ? "" : null);
  if (!teamId || !userId || !channelId || !triggerId || text === null) {
    throw new HTTPException(400, { message: "invalid Slack command payload" });
  }
  return {
    providerEventId: `command:${triggerId}`,
    providerMessageId: `command:${triggerId}`,
    slackTeamId: teamId,
    slackUserId: userId,
    slackChannelId: channelId,
    slackMessageTs: triggerId.slice(0, 64),
    slackThreadTs: null,
    triggerKind,
    text,
    hasFiles: false,
  };
}

/** What the Ask form borrows from this pipeline. */
function slackAskHelpers(deps: ApiRouteDeps): SlackAskHelpers {
  return {
    usableAgents: (installation, subjectId) => usableSlackAgentsFor(deps, installation, subjectId),
    linkUrl: (identity) => linkUrl(deps, identity),
    permanentDeliveryError: permanentSlackDeliveryError,
  };
}

async function requireManagedSlackLinkHuman(c: Context, deps: ApiRouteDeps) {
  if (c.req.header("authorization")) {
    throw new HTTPException(401, { message: "managed browser sign-in required" });
  }
  const context = await requireAccessContext(c, deps);
  if (context.mode !== "managed" || !context.subjectId.startsWith("user:")) {
    throw new HTTPException(403, { message: "managed browser sign-in required" });
  }
  return context;
}

function freshSlackLinkRequired() {
  return new HTTPException(400, {
    message: "This Slack link is invalid or expired. Request a fresh link from Slack.",
  });
}

function slackLinkAccessHttpError(error: unknown): HTTPException {
  if (error instanceof HTTPException) return error;
  if (!(error instanceof SlackUserLinkAccessPersistenceError)) throw error;
  if (error.code === "version_conflict" || error.code === "idempotency_conflict") {
    return new HTTPException(409, {
      message: "The Slack access request changed. Refresh and try again.",
    });
  }
  if (error.code === "state_conflict") {
    return new HTTPException(409, {
      message: "This Slack link is no longer pending. Request a fresh link from Slack.",
    });
  }
  return freshSlackLinkRequired();
}

function parseJsonObject(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    const result = record(parsed);
    if (result) return result;
  } catch {
    // normalized below
  }
  throw new HTTPException(400, { message: "invalid Slack JSON payload" });
}

import { type AccessGrant, turnCompletedReply } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  withStoredToolCalls,
  acceptSessionUserMessage,
  createSessionForRequest,
  hasPermission,
  requireSessionAuthorization,
  resolveWorkspaceCatalogSettings,
  withResolvedSessionAuthorization,
} from "@opengeni/core";
import {
  SessionAgentNotFoundError,
  type TeamsInstallation,
  type TeamsRoute,
  claimTeamsOutput,
  claimTeamsRoute,
  enqueueTeamsOutput,
  getSessionAuthorityProjection,
  getTeamsInstallation,
  getTeamsPendingMessage,
  getTeamsTurnRouting,
  invalidateTeamsGroup,
  listSessionEventPage,
  listTeamsInstallations,
  markTeamsTurnAnswered,
  personalWorkspaceClosedToNewWork,
  refuseTeamsRouteOutputs,
  releaseTeamsRoute,
  renewTeamsRoute,
  settleTeamsMessage,
  settleTeamsOutput,
  teamsAgentLabel,
  teamsGroupRouteActive,
  withSessionRlsActorContext,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { prepareAgentChatCreate } from "../../agent-chats";
import { loadTeamsMentionModelContext, markTeamsContextMention } from "../teams-context";
import type { TeamsNoticeLink } from "../teams-experience";
import { sameTeamsAudience } from "../teams-group";
import {
  isTeamsOrganizationAgentRoute,
  teamsOrganizationAgentInstructions,
  teamsOrganizationAgentNoticeText,
  teamsOrganizationAgentSessionOptions,
  teamsOrganizationAgentUnavailableText,
} from "../teams-organization-agents";
import {
  type TeamsMessage,
  teamsBotConfigured,
  teamsServiceUrl,
  teamsTenantEnabled,
} from "../teams-protocol";
import { teamsReplyHeader } from "../teams-routing";
import { type TeamsRoutedPayload, configuredBase } from "./context";
import { send, teamsReplyParts } from "./replies";
import {
  type TeamsRosterReader,
  groupAudience,
  routeActor,
  routeAudienceHolds,
  routeSessionWorkspace,
} from "./route-authority";
import { runtime } from "./runtime";

const inventoryCursors = new WeakMap<ApiRouteDeps, string>();

function sessionUrl(deps: ApiRouteDeps, r: TeamsRoute): string {
  return new URL(
    `/workspaces/${routeSessionWorkspace(r)}/sessions/${r.session_id}`,
    configuredBase(deps),
  ).toString();
}

async function readGroupRoster(
  deps: ApiRouteDeps,
  m: { serviceUrl: string; conversationId: string },
): Promise<unknown> {
  return (await runtime(deps)).api
    .fromServiceUrl({ serviceUrl: teamsServiceUrl(m.serviceUrl) })
    .conversations.getMembers(m.conversationId);
}

async function currentInstallation(deps: ApiRouteDeps, i: TeamsInstallation): Promise<boolean> {
  if (!teamsTenantEnabled(deps.settings, i.tenant_id)) return false;
  const live = await getTeamsInstallation(deps.db, i.tenant_id);
  return Boolean(
    live?.active && live.generation === i.generation && live.workspace_id === i.workspace_id,
  );
}

async function catalogDeps(deps: ApiRouteDeps, grant: AccessGrant): Promise<ApiRouteDeps> {
  const source = deps.catalogSourceSettings ?? deps.settings;
  return {
    ...deps,
    catalogSourceSettings: source,
    settings: (
      await resolveWorkspaceCatalogSettings(deps.db, source, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
      })
    ).settings,
  };
}

type TeamsSender = (
  message: Pick<TeamsMessage, "serviceUrl" | "conversationId" | "threadId" | "botId">,
  text: string,
  options?: { ai?: boolean; link?: TeamsNoticeLink },
) => Promise<string | null>;

/** Opens the chat's session in Opengeni. */
function sessionLink(deps: ApiRouteDeps, r: TeamsRoute): TeamsNoticeLink {
  return { title: "Open in Opengeni", url: sessionUrl(deps, r) };
}

/**
 * Queues a notice about the chat's session. It is sent as a card with a
 * button that opens the session. The stored text also writes the URL out
 * after `lead`, which is what a replica from before notice cards sends
 * during a rolling deploy, so the session stays reachable from Teams.
 */
async function enqueueSessionNotice(
  deps: ApiRouteDeps,
  i: TeamsInstallation,
  r: TeamsRoute,
  sequence: number,
  notice: { card: string; lead: string; after?: string },
): Promise<void> {
  const legacy = `${notice.lead}: ${sessionUrl(deps, r)}${notice.after ? `\n\n${notice.after}` : ""}`;
  await enqueueTeamsOutput(deps.db, i, r, sequence, [legacy], undefined, undefined, {
    link: "session",
    text: notice.after ? `${notice.card}\n\n${notice.after}` : notice.card,
  });
}

function admissionNotice(
  deps: ApiRouteDeps,
  r: TeamsRoute,
  kind: "admission" | "audience_changed",
): { text: string; link: TeamsNoticeLink } {
  const url = new URL(`/workspaces/${r.workspace_id}/plugins`, configuredBase(deps)).toString();
  return kind === "audience_changed"
    ? {
        text: "This chat's visibility changed, so your message was not added. Continue in Opengeni.",
        link: { title: "Continue in Opengeni", url },
      }
    : {
        text: "Opengeni could not start this task. Check your workspace access and chat settings in Opengeni.",
        link: { title: "Open Opengeni", url },
      };
}

/** What every Teams chat's agent is told about Teams. */
const TEAMS_SESSION_INSTRUCTIONS =
  "This conversation is delivered through Microsoft Teams. Replies are short by default: lead with the answer or outcome and any essential next step in a few sentences. Avoid headers, long lists, repeated conclusions, and detailed investigation logs unless the person asks for detail or the task requires it. Summarize completed work rather than narrating every step; preserve information needed to act or understand a material limitation. Human approvals and private information requests must be completed in the authenticated Opengeni chat.";

async function drainRoute(
  deps: ApiRouteDeps,
  i: TeamsInstallation,
  r: TeamsRoute,
  deliver: TeamsSender,
  readRoster: TeamsRosterReader,
): Promise<void> {
  if (
    !(await currentInstallation(deps, i)) ||
    (!r.personal &&
      !(r.group_audience
        ? deps.settings.teamsBotAllowedGroupChatIds.includes(`${i.tenant_id}:${r.conversation_id}`)
        : deps.settings.teamsBotAllowedChannelIds.includes(`${i.tenant_id}:${r.channel_id}`)))
  )
    return;
  const verifyGroup = async () => {
    if (!r.group_audience) return true;
    try {
      if (!r.group_active) throw new Error("teams_group_inactive");
      const audience = await groupAudience(
        deps,
        i,
        { serviceUrl: r.service_url, conversationId: r.conversation_id, botId: r.bot_id },
        readRoster,
      );
      if (
        !sameTeamsAudience(r.group_audience, audience) ||
        !(await teamsGroupRouteActive(deps.db, i, r))
      )
        throw new Error("teams_group_audience_changed");
      return true;
    } catch {
      await invalidateTeamsGroup(deps.db, i, r.conversation_id, {
        routeId: r.route_id,
        leaseToken: r.lease_token,
      });
      await refuseTeamsRouteOutputs(deps.db, i, r, "teams_group_audience_changed");
      return false;
    }
  };
  if (!(await verifyGroup())) return;
  const organizationAgent = isTeamsOrganizationAgentRoute(r);
  // The route's agent and its workspace's name, read once per drain.
  let agentLabel: Promise<{ name: string; workspaceName: string } | null> | undefined;
  const routeAgentLabel = () =>
    (agentLabel ??= r.agent_id
      ? teamsAgentLabel(deps.db, { accountId: i.account_id, agentId: r.agent_id })
      : Promise.resolve(null));
  const inbound = await getTeamsPendingMessage(deps.db, i, r);
  if (inbound) {
    const actor = await routeActor(deps, i, r, inbound.actor_id);
    if (
      !actor ||
      actor.subjectId !== inbound.subject_id ||
      !hasPermission(actor.grant.permissions, "sessions:create") ||
      (r.personal && actor.subjectId !== r.subject_id)
    ) {
      await settleTeamsMessage(deps.db, i, r, inbound.event_id, "teams_actor_access_revoked");
      return;
    }
    const { grant } = actor;
    const text = inbound.payload.text;
    if (typeof text !== "string") throw new Error("teams_inbox_payload_invalid");
    // Recorded channel or group chat messages before this mention: since the
    // previous mention when it continues the conversation's chat.
    const modelContext = await loadTeamsMentionModelContext(
      deps,
      i,
      inbound.payload,
      r.session_bound,
    );
    const scoped = await catalogDeps(deps, grant);
    const admissionActor = await routeActor(deps, i, r, inbound.actor_id);
    if (
      !(await currentInstallation(deps, i)) ||
      admissionActor?.subjectId !== inbound.subject_id ||
      !(await renewTeamsRoute(deps.db, i, r))
    )
      return;
    try {
      let turnId: string | null;
      // Set when the route's agent went away and a plain chat answers instead.
      let agentDropped = false;
      if (!r.session_bound) {
        // Personal workspaces were turned off after this 1:1 route was made:
        // refuse with the admission notice; the next message starts in the
        // installation's workspace.
        if (
          r.session_workspace_id &&
          (await personalWorkspaceClosedToNewWork(deps.db, {
            accountId: i.account_id,
            workspaceId: r.session_workspace_id,
          }))
        )
          throw new HTTPException(403, { message: "personal_workspace_closed" });
        const createRouteSession = async (agentId: string | null) => {
          const payload: Record<string, unknown> = {
            requestedSessionId: r.session_id,
            ...(agentId ? { agentId } : {}),
            initialMessage: text,
            ...(modelContext ? { modelContext } : {}),
            // An organization agent's chat belongs to its workspace, whose
            // members can see it; every other 1:1 chat is Only me.
            visibility: r.personal && !organizationAgent ? "private" : "workspace",
            idempotencyKey: `teams:${r.route_id}`,
            clientEventId: inbound.event_id,
            instructions: organizationAgent
              ? `${TEAMS_SESSION_INSTRUCTIONS}\n\n${teamsOrganizationAgentInstructions(
                  (await routeAgentLabel())?.workspaceName ?? null,
                )}`
              : TEAMS_SESSION_INSTRUCTIONS,
            ...(organizationAgent ? teamsOrganizationAgentSessionOptions(deps.settings) : {}),
          };
          // A workspace agent's chat gets its Memory guidance and tools, as
          // an app or Slack chat with the agent does.
          const agentChat =
            agentId && !organizationAgent
              ? await prepareAgentChatCreate(scoped, grant, routeSessionWorkspace(r), payload)
              : undefined;
          return createSessionForRequest(
            scoped,
            grant,
            routeSessionWorkspace(r),
            payload,
            undefined,
            {
              ...agentChat,
              teamsConversation: {
                routeId: r.route_id,
                eventId: inbound.event_id,
                leaseToken: r.lease_token!,
                installationGeneration: i.generation,
              },
            },
          );
        };
        // An agent that went away between routing and create answers as a
        // plain chat in the same workspace, as in Slack. An organization
        // agent's chat is the agent's or nothing.
        const created = await createRouteSession(r.agent_id ?? null).catch((error: unknown) => {
          if (r.agent_id && error instanceof SessionAgentNotFoundError) {
            if (organizationAgent)
              throw new HTTPException(403, { message: "teams_organization_agent_unavailable" });
            agentDropped = true;
            return createRouteSession(null);
          }
          throw error;
        });
        turnId = created.initialTurnId;
      } else {
        const accepted = await acceptSessionUserMessage(
          scoped,
          grant,
          routeSessionWorkspace(r),
          r.session_id,
          {
            text,
            ...(modelContext ? { modelContext } : {}),
            clientEventId: inbound.event_id,
            teamsConversation: {
              routeId: r.route_id,
              eventId: inbound.event_id,
              leaseToken: r.lease_token!,
              installationGeneration: i.generation,
            },
          },
        );
        turnId = accepted.turn.id;
      }
      // With routing, the first reply of a new chat names where it went when
      // routing made a real choice.
      const routing = (inbound.payload as TeamsRoutedPayload).teamsRouting;
      const where =
        routing?.announce && routing.workspaceLabel
          ? ` in **${routing.workspaceLabel}**${routing.agentName && !agentDropped ? ` with **${routing.agentName}**` : ""}`
          : "";
      const disclaimer = `${deps.settings.teamsAppName} is an AI agent and can make mistakes. Send **help** for tips and commands.`;
      if (!r.session_bound && organizationAgent) {
        // Only the workspace's members can open this chat, so no link. The
        // person is told once, on their chat's first reply, who can see it.
        const agent = await routeAgentLabel();
        await enqueueTeamsOutput(deps.db, i, r, 0, [
          [
            `Started${where}.`,
            teamsOrganizationAgentNoticeText(
              agent?.name ?? routing?.agentName ?? "This agent",
              agent?.workspaceName ?? routing?.workspaceLabel ?? null,
            ),
            disclaimer,
          ].join("\n\n"),
        ]);
      } else if (!r.session_bound)
        await enqueueSessionNotice(deps, i, r, 0, {
          card: `Started${where}. Follow progress or approve requests in Opengeni.`,
          lead: `Started${where}. Follow progress or approve requests`,
          ...(r.personal ? { after: disclaimer } : {}),
        });
      await settleTeamsMessage(deps.db, i, r, inbound.event_id, null, turnId);
      r.session_bound = true;
      // The chat has now seen this mention and its context: a later mention
      // that continues the chat reads back only to here. Refused mentions
      // stay ordinary context.
      const { conversationId, eventId } = inbound.payload as Record<string, unknown>;
      if (typeof conversationId === "string" && typeof eventId === "string")
        await markTeamsContextMention(deps, i, { conversationId, eventId }).catch(() =>
          deps.observability?.info("Teams authenticated activity outcome", {
            reason: "context_mention_mark_failed",
          }),
        );
    } catch (error) {
      if (error instanceof HTTPException && error.status >= 400 && error.status < 500) {
        const noticeKind =
          error.message === "teams_session_audience_changed" ? "audience_changed" : "admission";
        // An organization agent's asker can't act on Opengeni's workspace
        // pages: they are told the agent isn't available, without a link.
        const noticeText = organizationAgent
          ? teamsOrganizationAgentUnavailableText(
              (await routeAgentLabel())?.name ??
                (inbound.payload as TeamsRoutedPayload).teamsRouting?.agentName ??
                "This agent",
            )
          : admissionNotice(deps, r, noticeKind).text;
        await enqueueTeamsOutput(deps.db, i, r, -1, [noticeText], {
          eventId: inbound.event_id,
          kind: noticeKind,
        });
        await settleTeamsMessage(
          deps.db,
          i,
          r,
          inbound.event_id,
          `session_admission_${error.status}`,
        );
      } else throw error;
    }
  }
  const ownerActor = await routeActor(deps, i, r, r.actor_id);
  if (
    !ownerActor ||
    ownerActor.subjectId !== r.subject_id ||
    !hasPermission(ownerActor.grant.permissions, "sessions:read")
  ) {
    await refuseTeamsRouteOutputs(deps.db, i, r, "teams_owner_access_revoked");
    return;
  }
  const owner = ownerActor.grant;
  let output = await claimTeamsOutput(deps.db, i, r, true);
  if (!output) {
    if (r.session_bound) {
      const authorization = await requireSessionAuthorization(deps, owner, {
        sessionId: r.session_id,
        operation: "session.stream.read",
        surface: "core",
      });
      const scope = <T>(fn: () => Promise<T>) =>
        authorization
          ? withResolvedSessionAuthorization(authorization, fn)
          : withSessionRlsActorContext({ subjectId: owner.subjectId }, fn);
      const audience = await scope(() =>
        getSessionAuthorityProjection(deps.db, routeSessionWorkspace(r), r.session_id),
      );
      if (!routeAudienceHolds(r, audience)) {
        await refuseTeamsRouteOutputs(deps.db, i, r, "teams_destination_audience_changed");
        return;
      }
      // Replies say who answered and where: an agent's always (Teams shows
      // one bot name), and a one-off `in <Workspace>: …` or app-name
      // message's, which otherwise says nothing about the workspace it went to.
      // What this chat's own messages said about routing, per turn, once per pass.
      const turnRouting = new Map<string, Promise<Record<string, unknown>[]>>();
      const routingOf = (turnId: string) => {
        let pending = turnRouting.get(turnId);
        if (!pending) {
          pending = getTeamsTurnRouting(deps.db, i, r, turnId);
          turnRouting.set(turnId, pending);
        }
        return pending;
      };
      // An organization agent's chat is visible to its workspace, whose
      // members can start turns in it with their own access. Only turns the
      // asker's own Teams messages started are sent to them. This relies on
      // an inbox row being linked to its turn (settleTeamsMessage) before
      // that turn's events are drained: admission and appends settle it
      // earlier in the same pass, so an own turn is never skipped.
      const forThisChat = async (turnId: string | null | undefined) =>
        !organizationAgent || (Boolean(turnId) && (await routingOf(turnId!)).length > 0);
      const replyHeader = async (turnId: string | null) => {
        const agent = await routeAgentLabel();
        if (agent)
          return teamsReplyHeader({ agentName: agent.name, workspaceName: agent.workspaceName });
        if (!turnId) return null;
        const oneOff = (await routingOf(turnId)).find(
          (routing) => routing.oneOff === true && typeof routing.workspaceLabel === "string",
        );
        return oneOff
          ? teamsReplyHeader({ agentName: null, workspaceName: oneOff.workspaceLabel as string })
          : null;
      };
      const page = await scope(() =>
        withStoredToolCalls(
          deps,
          "teams",
          { workspaceId: routeSessionWorkspace(r), sessionId: r.session_id },
          () =>
            listSessionEventPage(deps.db, routeSessionWorkspace(r), r.session_id, {
              after: Number(r.delivered_sequence),
              limit: 100,
              maxBytes: 256 * 1024,
            }),
        ),
      );
      for (const event of page.events) {
        const payload = event.payload as Record<string, unknown>;
        if (!(await forThisChat(event.turnId))) {
          // Moves the route past another person's turn without sending it.
          await enqueueTeamsOutput(deps.db, i, r, event.sequence, []);
          continue;
        }
        if (event.type === "turn.completed") {
          const reply =
            typeof payload.output === "string" && payload.output.trim()
              ? payload.output
              : turnCompletedReply(payload);
          const header = reply ? await replyHeader(event.turnId ?? null) : null;
          const text = header && reply ? `${header}\n\n${reply}` : reply;
          await enqueueTeamsOutput(
            deps.db,
            i,
            r,
            event.sequence,
            text ? teamsReplyParts(text) : [],
            undefined,
            { turnId: event.turnId ?? null },
          );
          if (event.turnId) await markTeamsTurnAnswered(deps.db, i, r, event.turnId);
          continue;
        }
        const notice =
          event.type === "session.requiresAction" || event.type === "session.humanInput.requested"
            ? {
                card: "Your task needs your input or approval in the secure Opengeni chat.",
                lead: "Your task needs your input or approval. Open the secure Opengeni chat",
                // Nobody approves an organization agent's chat (it runs
                // unattended), and its asker can't open it.
                plain:
                  "This request needs an approval or input that only a member of the agent's workspace can give.",
              }
            : event.type === "turn.failed"
              ? {
                  card: "The task could not finish. The details are in Opengeni.",
                  lead: "The task could not finish. Open Opengeni for details",
                  plain: "The task could not finish.",
                }
              : null;
        // Without a notice this still moves the route past the event.
        if (notice && organizationAgent)
          await enqueueTeamsOutput(deps.db, i, r, event.sequence, [notice.plain]);
        else if (notice) await enqueueSessionNotice(deps, i, r, event.sequence, notice);
        else await enqueueTeamsOutput(deps.db, i, r, event.sequence, []);
        if (notice && event.turnId) await markTeamsTurnAnswered(deps.db, i, r, event.turnId);
      }
    }
    output = await claimTeamsOutput(deps.db, i, r);
  }
  if (!output) return;
  // Recheck both sides immediately before the external side effect.
  const liveActor = await routeActor(deps, i, r, r.actor_id);
  const liveOwner = liveActor?.grant;
  if (
    !(await currentInstallation(deps, i)) ||
    !liveOwner ||
    liveActor?.subjectId !== r.subject_id
  ) {
    await settleTeamsOutput(deps.db, i, output.operation_id, {
      state: "failed",
      error: "teams_authority_revoked",
    });
    return;
  }
  if (Number(output.source_sequence) !== -1) {
    const deliveryAuthorization = await requireSessionAuthorization(deps, liveOwner, {
      sessionId: r.session_id,
      operation: "session.stream.read",
      surface: "core",
    });
    const deliveryAudience = await (deliveryAuthorization
      ? withResolvedSessionAuthorization(deliveryAuthorization, () =>
          getSessionAuthorityProjection(deps.db, routeSessionWorkspace(r), r.session_id),
        )
      : withSessionRlsActorContext({ subjectId: liveOwner.subjectId }, () =>
          getSessionAuthorityProjection(deps.db, routeSessionWorkspace(r), r.session_id),
        ));
    if (!routeAudienceHolds(r, deliveryAudience) || !(await renewTeamsRoute(deps.db, i, r))) {
      await settleTeamsOutput(deps.db, i, output.operation_id, {
        state: "failed",
        error: "teams_delivery_authority_changed",
      });
      return;
    }
  } else if (Number(output.source_sequence) !== -1 || !(await renewTeamsRoute(deps.db, i, r))) {
    await settleTeamsOutput(deps.db, i, output.operation_id, {
      state: "failed",
      error: "teams_unbound_output_refused",
    });
    return;
  }
  if (!(await verifyGroup())) {
    await settleTeamsOutput(deps.db, i, output.operation_id, {
      state: "failed",
      error: "teams_group_audience_changed",
    });
    return;
  }
  try {
    const notice =
      Number(output.source_sequence) === -1 && !isTeamsOrganizationAgentRoute(r)
        ? admissionNotice(
            deps,
            r,
            output.payload.notice === "audience_changed" ? "audience_changed" : "admission",
          )
        : null;
    const id = await deliver(
      {
        serviceUrl: r.service_url,
        conversationId: r.conversation_id,
        threadId: r.thread_id,
        botId: r.bot_id,
      },
      notice
        ? notice.text
        : output.payload.link === "session"
          ? (output.payload.cardText ?? output.payload.text)
          : output.payload.text,
      notice
        ? { link: notice.link }
        : output.payload.link === "session"
          ? { link: sessionLink(deps, r) }
          : { ai: output.payload.ai === true },
    );
    await settleTeamsOutput(deps.db, i, output.operation_id, {
      state: "delivered",
      ...(id ? { providerMessageId: id } : {}),
    });
  } catch (error) {
    const response = (error as { response?: { status?: number; headers?: Record<string, string> } })
      ?.response;
    if (response?.status === 429) {
      const seconds = Number(response.headers?.["retry-after"]);
      await settleTeamsOutput(deps.db, i, output.operation_id, {
        state: "pending",
        error: "teams_throttled",
        retryMs: Number.isFinite(seconds)
          ? Math.max(1000, Math.min(seconds * 1000, 3_600_000))
          : 60_000,
      });
    } else
      await settleTeamsOutput(deps.db, i, output.operation_id, {
        state:
          response?.status && response.status >= 400 && response.status < 500
            ? "failed"
            : "unknown",
        error: "teams_delivery_failed",
      });
  }
}

export async function drainTeamsBotOnce(
  deps: ApiRouteDeps,
  deliver: TeamsSender = async (m, text, options) => send(await runtime(deps), m, text, options),
  readRoster: TeamsRosterReader = async (m) => readGroupRoster(deps, m),
): Promise<void> {
  if (
    !teamsBotConfigured(deps.settings) ||
    (!deps.settings.teamsBotEnabled && !deps.settings.teamsBotAllowedTenantIds.length)
  )
    return;
  const installations = await listTeamsInstallations(deps.db, inventoryCursors.get(deps) ?? null);
  if (installations.length === 100) inventoryCursors.set(deps, installations.at(-1)!.tenant_id);
  else inventoryCursors.delete(deps);
  for (const i of installations) {
    if (!teamsTenantEnabled(deps.settings, i.tenant_id)) continue;
    try {
      await drainInstallation(deps, i, deliver, readRoster);
    } catch (error) {
      // One organization's failure must not hold up the ones after it. The
      // released route is claimed again on a later pass.
      reportTeamsPumpFailure(deps, error);
    }
  }
}

async function drainInstallation(
  deps: ApiRouteDeps,
  i: TeamsInstallation,
  deliver: TeamsSender,
  readRoster: TeamsRosterReader,
): Promise<void> {
  const route = await claimTeamsRoute(deps.db, i);
  if (!route) return;
  const renewal = setInterval(() => {
    void renewTeamsRoute(deps.db, i, route).catch(() => false);
  }, 30_000);
  try {
    await drainRoute(deps, i, route, deliver, readRoster);
  } finally {
    clearInterval(renewal);
    await releaseTeamsRoute(deps.db, i, route);
  }
}

function reportTeamsPumpFailure(deps: ApiRouteDeps, error: unknown): void {
  deps.observability?.error("Teams conversation processing failed", {
    origin: "api",
    errorClass: error instanceof Error ? error.name : "TeamsPumpError",
  });
}

export function startTeamsBotPump(deps: ApiRouteDeps): () => void {
  let running = false;
  let stopped = false;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      await drainTeamsBotOnce(deps);
    } catch (error) {
      reportTeamsPumpFailure(deps, error);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => {
    void tick();
  }, 2000);
  timer.unref?.();
  void tick();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

import type { AccessGrant } from "@opengeni/contracts";
import { type ApiRouteDeps, hasPermission } from "@opengeni/core";
import {
  type TeamsGroupAudience,
  type TeamsInstallation,
  type TeamsRoute,
  getTeamsActor,
  getTeamsAgentInWorkspace,
  getTeamsChatChoice,
  getWorkspaceGrant,
  namedSubjectHasLiveWorkspaceAuthority,
  namedSubjectIsActiveOrganizationMember,
  namedSubjectPersonalWorkspaceId,
  personalWorkspaceClosedToNewWork,
  resolveNamedManagedPersonalWorkspaceGrant,
  resolveSlackTargetAuthority,
} from "@opengeni/db";
import type { TeamsExperienceState } from "../teams-experience";
import { resolveTeamsGroupAudience } from "../teams-group";
import {
  isTeamsOrganizationAgentRoute,
  teamsOrganizationAgentGrant,
} from "../teams-organization-agents";
import {
  loadTeamsRouteDirectory,
  resolveTeamsRoute,
  teamsWorkspaceInReach,
} from "../teams-routing";

/** The workspace a route's session lives in. */
/** What deciding who a route's work runs as reads from the route. */
type TeamsRoutePrincipal = Pick<
  TeamsRoute,
  "route_id" | "workspace_id" | "subject_id" | "personal" | "session_workspace_id" | "agent_id"
>;

export function routeSessionWorkspace(
  r: Pick<TeamsRoute, "session_workspace_id" | "workspace_id">,
): string {
  return r.session_workspace_id ?? r.workspace_id;
}

/** Only stored, cryptographically linked actors reach this grant resolver. */
export async function actorGrant(
  deps: ApiRouteDeps,
  i: TeamsInstallation,
  actorId: string,
): Promise<AccessGrant | null> {
  const subjectId = await getTeamsActor(deps.db, i, actorId);
  if (!subjectId) return null;
  const grant = await getWorkspaceGrant(deps.db, subjectId, i.workspace_id, {
    principalKind: "human_session",
  });
  if (!grant || grant.accountId !== i.account_id) return null;
  if (
    !(await namedSubjectHasLiveWorkspaceAuthority(deps.db, {
      accountId: i.account_id,
      workspaceId: i.workspace_id,
      subjectId,
    }))
  )
    return null;
  return grant;
}

/** The linked person's own Personal workspace grant, when they have one in
 * this organization, may start chats there, and Personal workspaces are on.
 * The workspace comes from their active membership pointer, never Teams. */
export async function ownPersonalWorkspaceGrant(
  deps: ApiRouteDeps,
  i: TeamsInstallation,
  subjectId: string,
  workspaceId?: string,
): Promise<AccessGrant | null> {
  const personal = await namedSubjectPersonalWorkspaceId(deps.db, {
    accountId: i.account_id,
    subjectId,
  });
  if (!personal || personal === i.workspace_id || (workspaceId && personal !== workspaceId))
    return null;
  return await resolveNamedManagedPersonalWorkspaceGrant(deps.db, {
    accountId: i.account_id,
    workspaceId: personal,
    subjectId,
  });
}

/** Where a new 1:1 chat from this linked person lands: their own Personal
 * workspace while they can start chats there, as a Slack bot DM does. */
export async function teamsChatPersonalWorkspace(
  deps: ApiRouteDeps,
  i: TeamsInstallation,
  subjectId: string,
): Promise<string | null> {
  const grant = await ownPersonalWorkspaceGrant(deps, i, subjectId);
  if (
    !grant ||
    !hasPermission(grant.permissions, "sessions:create") ||
    (await personalWorkspaceClosedToNewWork(deps.db, {
      accountId: i.account_id,
      workspaceId: grant.workspaceId,
    }))
  )
    return null;
  return grant.workspaceId;
}

/** The grant a route's session work uses: the installation workspace's, or
 * for a 1:1 chat in the person's Personal workspace, that workspace's. */
async function routeSessionGrant(
  deps: ApiRouteDeps,
  i: TeamsInstallation,
  r: TeamsRoutePrincipal,
  identity: AccessGrant,
): Promise<AccessGrant | null> {
  if (!r.session_workspace_id) return identity;
  if (!r.personal || identity.subjectId !== r.subject_id) return null;
  return await ownPersonalWorkspaceGrant(deps, i, identity.subjectId, r.session_workspace_id);
}

/**
 * With workspace routing, who a linked Teams person is: their link, while
 * they are an active full member of the installation's organization (read
 * live). The link is an organization fact, like a Slack link by organization
 * membership; what they can do is decided per workspace by
 * `teamsTargetGrant`. Without routing it is the installation workspace's
 * grant, as before.
 */
export async function teamsIdentity(
  deps: ApiRouteDeps,
  i: TeamsInstallation,
  actorId: string,
): Promise<{ subjectId: string } | null> {
  if (!deps.settings.teamsWorkspaceRoutingEnabled) return await actorGrant(deps, i, actorId);
  const subjectId = await getTeamsActor(deps.db, i, actorId);
  if (!subjectId) return null;
  return (await namedSubjectIsActiveOrganizationMember(deps.db, {
    accountId: i.account_id,
    subjectId,
  }))
    ? { subjectId }
    : null;
}

/**
 * The person's live authority in one workspace of the installation's
 * organization: their membership there, or their own Personal workspace,
 * either one only while they still hold it (Slack's target authority), and
 * only while the organization's Teams reach includes that workspace.
 */
export async function teamsTargetGrant(
  db: ApiRouteDeps["db"],
  i: TeamsInstallation,
  subjectId: string,
  workspaceId: string,
): Promise<AccessGrant | null> {
  const grant = await resolveSlackTargetAuthority(db, {
    subjectId,
    targetAccountId: i.account_id,
    targetWorkspaceId: workspaceId,
  });
  return grant &&
    grant.accountId === i.account_id &&
    grant.workspaceId === workspaceId &&
    (await teamsWorkspaceInReach(db, i, subjectId, workspaceId))
    ? grant
    : null;
}

/**
 * The grant a route's work runs with for `actorId`, read live. A 1:1 route
 * with workspace routing uses the linked person's authority in the route's
 * own workspace; everything else keeps the installation's rules.
 */
async function routeActorGrant(
  deps: ApiRouteDeps,
  i: TeamsInstallation,
  r: TeamsRoutePrincipal,
  actorId: string,
): Promise<AccessGrant | null> {
  if (deps.settings.teamsWorkspaceRoutingEnabled && r.personal) {
    const identity = await teamsIdentity(deps, i, actorId);
    if (!identity || identity.subjectId !== r.subject_id) return null;
    return await teamsTargetGrant(deps.db, i, identity.subjectId, routeSessionWorkspace(r));
  }
  const identity = await actorGrant(deps, i, actorId);
  return identity && (await routeSessionGrant(deps, i, r, identity));
}

/**
 * Who a route's work runs as for `actorId`, read live, and the linked person
 * behind it. Usually that person's own grant (`routeActorGrant`). A route
 * made for an organization agent's open use runs as the agent's service
 * principal instead, only while the person is still linked and an active
 * full member of the organization, the agent is still open to the
 * organization in the route's workspace, and the reach still includes it.
 */
export async function routeActor(
  deps: ApiRouteDeps,
  i: TeamsInstallation,
  r: TeamsRoutePrincipal,
  actorId: string,
): Promise<{ grant: AccessGrant; subjectId: string } | null> {
  if (isTeamsOrganizationAgentRoute(r)) {
    if (!deps.settings.teamsWorkspaceRoutingEnabled || !r.personal || !r.agent_id) return null;
    const identity = await teamsIdentity(deps, i, actorId);
    if (!identity || identity.subjectId !== r.subject_id) return null;
    const workspaceId = routeSessionWorkspace(r);
    const agent = await getTeamsAgentInWorkspace(deps.db, {
      accountId: i.account_id,
      workspaceId,
      agentId: r.agent_id,
    });
    if (
      !agent?.organizationAccess ||
      agent.accountId !== i.account_id ||
      !(await teamsWorkspaceInReach(deps.db, i, identity.subjectId, workspaceId))
    )
      return null;
    return {
      grant: teamsOrganizationAgentGrant(agent, {
        tenantId: i.tenant_id,
        actorId,
        opengeniSubjectId: identity.subjectId,
      }),
      subjectId: identity.subjectId,
    };
  }
  const grant = await routeActorGrant(deps, i, r, actorId);
  return grant ? { grant, subjectId: grant.subjectId } : null;
}

/** Whether a route's session still has the audience the route was made for. */
export function routeAudienceHolds(
  r: TeamsRoute,
  audience: { visibility: string; ownerSubjectId: string | null } | null,
): boolean {
  if (!audience) return false;
  // An organization agent's chat is visible to its workspace's members.
  if (isTeamsOrganizationAgentRoute(r))
    return r.personal && audience.visibility === "workspace_shared";
  if (!r.personal) return audience.visibility !== "user_private";
  return audience.visibility === "user_private" && audience.ownerSubjectId === r.subject_id;
}

export type TeamsRosterReader = (m: {
  serviceUrl: string;
  conversationId: string;
  botId: string;
}) => Promise<unknown>;

export async function groupAudience(
  deps: ApiRouteDeps,
  i: TeamsInstallation,
  m: { serviceUrl: string; conversationId: string; botId: string },
  read: TeamsRosterReader,
): Promise<TeamsGroupAudience> {
  return resolveTeamsGroupAudience(await read(m), i.tenant_id, m.botId, async (actorId) => {
    const grant = await actorGrant(deps, i, actorId);
    return grant && hasPermission(grant.permissions, "sessions:read") ? grant.subjectId : null;
  });
}

/**
 * With workspace routing, where a linked person's 1:1 chat goes now, for the
 * welcome and help. Nothing without it.
 */
export async function teamsRoutingState(
  deps: ApiRouteDeps,
  i: TeamsInstallation,
  who: { actorId: string; subjectId: string },
): Promise<Pick<TeamsExperienceState, "routing">> {
  if (!deps.settings.teamsWorkspaceRoutingEnabled) return {};
  const [directory, choice] = await Promise.all([
    loadTeamsRouteDirectory(deps.db, i, who.subjectId),
    getTeamsChatChoice(deps.db, i, who),
  ]);
  const now = resolveTeamsRoute({
    text: "",
    appName: deps.settings.teamsAppName,
    directory,
    choice,
  });
  return {
    routing:
      now.kind === "resolved"
        ? { workspaceLabel: now.workspaceLabel, agentName: now.agentName }
        : { workspaceLabel: null, agentName: null },
  };
}

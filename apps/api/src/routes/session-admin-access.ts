import {
  ApproveWithWorkspaceAccessRequest,
  GrantSessionAdminAccessRequest,
  GrantSessionWorkspaceAccessRequest,
  OrganizationAgentAdminAccess,
  SessionAccessDefault,
  SessionAdminAccess,
  UpdateSessionAccessDefaultRequest,
  UpdateOrganizationAgentAdminAccessRequest,
  type AccessGrant,
  type SessionAuthorizationOperation,
} from "@opengeni/contracts";
import {
  currentSiteSessionOrigin,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireSessionAuthorization,
  SessionAuthorizationDeniedError,
  SessionAuthorizationUnavailableError,
  withResolvedSessionAuthorization,
  type ApiRouteDeps,
} from "@opengeni/core";
import {
  getManagedUserProfilesByIds,
  getOrganizationAgentAdminAccess,
  getSessionAdminAccessView,
  getSessionAccessDefault,
  grantSessionAdminAccess,
  nestedPostgresSqlState,
  revokeSessionAdminAccess,
  setSessionAccessDefault,
  type SessionAccessReach,
  type SessionAdminAccessGrant,
  SessionAdminAccessNotAllowedError,
  SessionAdminAccessNotOwnSessionError,
  SessionAdminAccessNotWorkspaceMemberError,
  setOrganizationAgentAdminAccess,
} from "@opengeni/db";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
  isAgentActingAsPerson,
  isAgentWithFullAccess,
  requireFullAccessIfAgent,
} from "../http/acting-person";
import { requireOrganizationCodexHuman } from "./codex/authority";
import { requireSameOriginBrowserMutation } from "../http/browser-mutation-origin";
import { parseRequestBody } from "../http/request-body";
import { requireAiProcessingConsent } from "./ai-processing-consent";
import { acceptApprovalDecision } from "./sessions/approval-decision";
import { sessionAuthorizationHttpError } from "./sessions/http-responses";
import { speaksAsSignedInPerson } from "./sessions/signed-in-person";

/* ----------------------------------------------------------------------------
   Full access for agent sessions (named "admin access" in the API).

   An organization allows it (off by default). Any member then gives a
   session they started themselves their access for an hour by default, a
   number of hours they choose, or with no time limit: the agent there gets
   the organization's actions and runs them as that person, with exactly what
   they can do right now (an owner or admin can manage more than a member). It ends by itself when the time is up. Turning the
   organization setting off ends every session's admin access.
   A session can instead have full access in its own workspace only, by its own
   route and with no time limit unless one is chosen. An agent with
   the person's full access (such as one with admin access) can do all of
   this as them; an agent with less can read the state and end access, never
   start it.
   -------------------------------------------------------------------------- */

const OrganizationId = z.string().uuid();

function parseOrganizationId(value: string | undefined): string {
  const parsed = OrganizationId.safeParse(value);
  if (!parsed.success) throw new HTTPException(404, { message: "organization not found" });
  return parsed.data;
}

function administratorsOnly(error: unknown): never {
  if (nestedPostgresSqlState(error) === "42501") {
    throw new HTTPException(403, {
      message: "Only organization owners and admins can change this setting",
    });
  }
  throw error;
}

async function authorizeSession(
  c: Context,
  deps: ApiRouteDeps,
  operation: SessionAuthorizationOperation,
) {
  const workspaceId = c.req.param("workspaceId")!;
  const sessionId = c.req.param("sessionId")!;
  if (!z.string().uuid().safeParse(sessionId).success) {
    throw new HTTPException(404, { message: "Session not found" });
  }
  const grantAuthorization = await requireAccessGrantAuthorization(
    c,
    deps,
    workspaceId,
    operation === "session.read" ? "sessions:read" : "sessions:control",
  );
  const { grant } = grantAuthorization;
  try {
    const authorization = await requireSessionAuthorization(deps, grant, {
      sessionId,
      operation,
      surface: "http",
    });
    return { grant, grantAuthorization, workspaceId, sessionId, authorization };
  } catch (error) {
    if (error instanceof SessionAuthorizationDeniedError) {
      throw new HTTPException(404, { message: "Session not found" });
    }
    if (error instanceof SessionAuthorizationUnavailableError) {
      throw new HTTPException(503, { message: "session authorization is unavailable" });
    }
    throw error;
  }
}

/**
 * Whether this request is the person themselves, who may give a session access
 * with their yes to one action: never an agent or key acting as them, also with
 * all their access, nor a page's code.
 */
function mayApproveWithAccess(
  c: Context,
  deps: ApiRouteDeps,
  { grant, grantAuthorization }: Awaited<ReturnType<typeof authorizeSession>>,
): boolean {
  return (
    !isAgentActingAsPerson(c) &&
    !currentSiteSessionOrigin() &&
    (grant.principalKind === undefined || grant.principalKind === "human_session") &&
    speaksAsSignedInPerson(deps.settings, grant, grantAuthorization)
  );
}

/** Why the session can't be given the person's access; anything else is thrown on. */
function accessRefused(error: unknown): never {
  if (error instanceof SessionAdminAccessNotAllowedError) {
    throw new HTTPException(409, { message: error.message });
  }
  if (
    error instanceof SessionAdminAccessNotOwnSessionError ||
    error instanceof SessionAdminAccessNotWorkspaceMemberError
  ) {
    throw new HTTPException(403, { message: error.message, cause: error });
  }
  throw error;
}

async function personName(deps: ApiRouteDeps, subjectId: string): Promise<string | null> {
  if (!subjectId.startsWith("user:")) return null;
  const [profile] = await getManagedUserProfilesByIds(deps.db, [subjectId.slice("user:".length)]);
  return profile?.name?.trim() || profile?.email || null;
}

export function registerSessionAdminAccessRoutes(app: Hono, deps: ApiRouteDeps): void {
  const organizationPath = "/v1/organizations/:organizationId/agent-admin-access";

  app.get(organizationPath, async (c) => {
    c.header("cache-control", "private, no-store");
    const organizationId = parseOrganizationId(c.req.param("organizationId"));
    await requireOrganizationCodexHuman(c, deps, organizationId);
    return c.json(
      OrganizationAgentAdminAccess.parse(
        await getOrganizationAgentAdminAccess(deps.db, organizationId),
      ),
    );
  });

  app.patch(organizationPath, async (c) => {
    requireFullAccessIfAgent(c, "Changing what agents may do for people");
    requireSameOriginBrowserMutation(c, deps);
    const organizationId = parseOrganizationId(c.req.param("organizationId"));
    const human = await requireOrganizationCodexHuman(c, deps, organizationId);
    const parsed = parseRequestBody(
      UpdateOrganizationAgentAdminAccessRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "invalid agent access setting" },
    );
    try {
      return c.json(
        OrganizationAgentAdminAccess.parse(
          await setOrganizationAgentAdminAccess(deps.db, {
            organizationId,
            actorSubjectId: human.subjectId,
            sessionAdminAccessAllowed: parsed.sessionAdminAccessAllowed,
            chatActionsAllowed: parsed.chatActionsAllowed,
          }),
        ),
      );
    } catch (error) {
      administratorsOnly(error);
    }
  });

  const sessionPath = "/v1/workspaces/:workspaceId/sessions/:sessionId/admin-access";

  const view = async (
    c: Context,
    target: Awaited<ReturnType<typeof authorizeSession>>,
  ): Promise<SessionAdminAccess> => {
    const read = () =>
      getSessionAdminAccessView(deps.db, {
        accountId: target.grant.accountId,
        workspaceId: target.workspaceId,
        sessionId: target.sessionId,
        viewerSubjectId: target.grant.subjectId,
      });
    const state = target.authorization
      ? await withResolvedSessionAuthorization(target.authorization, read)
      : await read();
    const asThePerson =
      (!isAgentActingAsPerson(c) || isAgentWithFullAccess(c)) &&
      (target.grant.principalKind === undefined || target.grant.principalKind === "human_session");
    const giver = async (grant: SessionAdminAccessGrant | null) =>
      grant && {
        subjectId: grant.grantedBySubjectId,
        name: await personName(deps, grant.grantedBySubjectId),
      };
    const mayEnd = (grant: SessionAdminAccessGrant | null) =>
      grant !== null &&
      (grant.grantedBySubjectId === target.grant.subjectId || state.viewerIsAdministrator);
    const canGrant = state.allowed && asThePerson && state.viewerStartedSession;
    const given = [state.grant, state.workspaceGrant].filter((grant) => grant !== null);
    return SessionAdminAccess.parse({
      active: state.active,
      grantedBy: state.active ? await giver(state.grant) : null,
      grantedAt: state.active ? (state.grant?.grantedAt ?? null) : null,
      expiresAt: state.active ? (state.grant?.expiresAt ?? null) : null,
      allowed: state.allowed,
      canGrant,
      // Ending it ends both, so whoever ends it must be able to end each.
      canRevoke: given.length > 0 && given.every(mayEnd),
      workspaceAccess: {
        active: state.workspaceActive,
        grantedBy: state.workspaceActive ? await giver(state.workspaceGrant) : null,
        grantedAt: state.workspaceActive ? (state.workspaceGrant?.grantedAt ?? null) : null,
        expiresAt: state.workspaceActive ? (state.workspaceGrant?.expiresAt ?? null) : null,
        ...(canGrant && mayApproveWithAccess(c, deps, target) ? { withApproval: true } : {}),
      },
      ended: asThePerson ? state.ended : null,
    });
  };

  app.get(sessionPath, async (c) => {
    c.header("cache-control", "private, no-store");
    const target = await authorizeSession(c, deps, "session.read");
    return c.json(await view(c, target));
  });

  /** Give the session `reach` as the person asking, for the time the request says. */
  const give = async (
    c: Context,
    reach: SessionAccessReach,
    request: typeof GrantSessionAdminAccessRequest | typeof GrantSessionWorkspaceAccessRequest,
  ) => {
    requireFullAccessIfAgent(
      c,
      reach === "workspace"
        ? "Giving a session full access in its workspace"
        : "Giving a session admin access",
    );
    // The phone and desktop apps sign in with a bearer credential, which a
    // page on another site can't send; only a cookie session must be same-origin.
    if (!c.req.header("authorization")) requireSameOriginBrowserMutation(c, deps);
    const target = await authorizeSession(c, deps, "session.tool_policy.write");
    // Only the person themselves (or an agent with their full access): never
    // an API key or another principal acting on the workspace.
    if (
      target.grant.principalKind !== undefined &&
      target.grant.principalKind !== "human_session"
    ) {
      throw new HTTPException(403, { message: "Give a session your access as yourself" });
    }
    const human = { subjectId: target.grant.subjectId };
    // No body means the default: one hour, or no time limit in the workspace.
    const raw = (await c.req.text().catch(() => "")).trim();
    let input: unknown = null;
    try {
      input = raw ? JSON.parse(raw) : {};
    } catch {
      input = null;
    }
    const body = request.safeParse(input);
    if (!body.success) {
      throw new HTTPException(422, {
        message:
          "durationHours must be a whole number of hours from 1 to 720, or null for no time limit",
      });
    }
    const grant = () =>
      grantSessionAdminAccess(deps.db, {
        organizationId: target.grant.accountId,
        workspaceId: target.workspaceId,
        sessionId: target.sessionId,
        actorSubjectId: human.subjectId,
        durationHours: body.data.durationHours,
        reach,
      });
    try {
      if (target.authorization) await withResolvedSessionAuthorization(target.authorization, grant);
      else await grant();
    } catch (error) {
      accessRefused(error);
    }
    return c.json(await view(c, target));
  };

  app.put(sessionPath, async (c) => await give(c, "everywhere", GrantSessionAdminAccessRequest));

  // Its own route, so an API that doesn't have it answers "not found" and never
  // gives access everywhere instead.
  app.put(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/workspace-access",
    async (c) => await give(c, "workspace", GrantSessionWorkspaceAccessRequest),
  );

  // The person's yes to one action together with that access: one transaction, so
  // a lost connection or a refusal never leaves one without the other. An API
  // without this route answers "not found" and does neither.
  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/workspace-access/approvals",
    async (c) => {
      if (!c.req.header("authorization")) requireSameOriginBrowserMutation(c, deps);
      await requireAiProcessingConsent(c, deps);
      const target = await authorizeSession(c, deps, "session.tool_policy.write");
      if (!mayApproveWithAccess(c, deps, target)) {
        throw new HTTPException(403, { message: "Give a session your access as yourself" });
      }
      const { grantAuthorization, sessionId, workspaceId } = target;
      const { approvalId, clientEventId } = parseRequestBody(
        ApproveWithWorkspaceAccessRequest,
        await c.req.json().catch(() => null),
        { status: 422, message: "invalid approval" },
      );
      try {
        await requireSessionAuthorization(deps, target.grant, {
          sessionId,
          operation: "session.approval.write",
          surface: "http",
        });
      } catch (error) {
        throw sessionAuthorizationHttpError(error);
      }
      const accept = () =>
        acceptApprovalDecision(deps, grantAuthorization, {
          workspaceId,
          sessionId,
          payload: { approvalId, decision: "approve" },
          // Apart from the ids of ordinary decisions: finding this one again means
          // that the access was given with it.
          clientEventId: `workspace-access:${clientEventId}`,
          givesWorkspaceAccess: true,
        });
      try {
        const event = target.authorization
          ? await withResolvedSessionAuthorization(target.authorization, accept)
          : await accept();
        return c.json({ event, access: await view(c, target) });
      } catch (error) {
        accessRefused(error);
      }
    },
  );

  app.delete(sessionPath, async (c) => {
    const target = await authorizeSession(c, deps, "session.tool_policy.write");
    const current = await view(c, target);
    // Only clears access past its time limit, for the person who gave it.
    const endedOnly = c.req.query("endedOnly") === "true";
    if (endedOnly ? current.ended !== null : current.canRevoke) {
      const revoke = () =>
        revokeSessionAdminAccess(deps.db, {
          accountId: target.grant.accountId,
          workspaceId: target.workspaceId,
          sessionId: target.sessionId,
          endedOnly,
        });
      if (target.authorization)
        await withResolvedSessionAuthorization(target.authorization, revoke);
      else await revoke();
    } else if (!endedOnly && (current.active || current.workspaceAccess?.active)) {
      throw new HTTPException(403, {
        message: "Only the person who gave this session access, or an owner or admin, can end it",
      });
    }
    return c.json(await view(c, target));
  });

  const defaultPath = "/v1/workspaces/:workspaceId/session-access-default";
  const whose = (grant: AccessGrant) => ({
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: grant.subjectId,
  });

  app.get(defaultPath, async (c) => {
    c.header("cache-control", "private, no-store");
    const grant = await requireAccessGrant(c, deps, c.req.param("workspaceId"), "sessions:read");
    return c.json(SessionAccessDefault.parse(await getSessionAccessDefault(deps.db, whose(grant))));
  });

  app.put(defaultPath, async (c) => {
    c.header("cache-control", "private, no-store");
    // Every session the person starts afterwards acts as them, so an agent
    // needs their full access or their yes to turn it on or off.
    requireFullAccessIfAgent(c, "Choosing full access for new sessions");
    if (!c.req.header("authorization")) requireSameOriginBrowserMutation(c, deps);
    const grant = await requireAccessGrant(c, deps, c.req.param("workspaceId"), "sessions:control");
    if (grant.principalKind !== undefined && grant.principalKind !== "human_session") {
      throw new HTTPException(403, { message: "Choose this for new sessions as yourself" });
    }
    const request = parseRequestBody(
      UpdateSessionAccessDefaultRequest,
      await c.req.json().catch(() => null),
      { status: 422, message: "invalid choice for new sessions" },
    );
    try {
      return c.json(
        SessionAccessDefault.parse(
          await setSessionAccessDefault(deps.db, { ...whose(grant), ...request }),
        ),
      );
    } catch (error) {
      if (error instanceof SessionAdminAccessNotAllowedError)
        throw new HTTPException(409, { message: error.message });
      if (error instanceof SessionAdminAccessNotWorkspaceMemberError)
        throw new HTTPException(403, { message: error.message });
      throw error;
    }
  });
}

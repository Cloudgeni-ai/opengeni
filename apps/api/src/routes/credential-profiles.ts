/**
 * Credential profile REST routes, under `/v1/workspaces/:workspaceId`.
 *
 * A credential profile maps environment variable names to secret references
 * that Opengeni adds to every command an agent runs (docs/secrets.md). The
 * routes read and store references only, never values. Reading needs
 * `secrets:list`; changing needs `secrets:write` plus the settings permission
 * of the level: workspace settings for the workspace (an admin, or the owner
 * of a Personal workspace), `sessions:control` and tool-policy access to the
 * chat for a session.
 */
import { CredentialProfileInput } from "@opengeni/contracts";
import {
  getSessionCredentialProfile,
  getWorkspaceCredentialProfile,
  isCredentialProfileError,
  requireAccessGrantAuthorization,
  requirePermission,
  requireWorkspaceSettingsGrant,
  setCredentialProfile,
  type ApiRouteDeps,
} from "@opengeni/core";
import type { Context, Hono } from "hono";
import { parseRequestJson } from "../http/request-body";
import { authorizeSession } from "./vaults";

const PREFIX = "/v1/workspaces/:workspaceId";

async function profileRoute(c: Context, handler: () => Promise<Response>): Promise<Response> {
  try {
    return await handler();
  } catch (error) {
    if (isCredentialProfileError(error)) {
      return c.json(
        {
          error: error.code,
          message: error.message,
          ...(error.details ? { details: error.details } : {}),
        },
        error.status,
      );
    }
    throw error;
  }
}

export function registerCredentialProfileRoutes(app: Hono, deps: ApiRouteDeps): void {
  app.get(`${PREFIX}/credential-profile`, (c) =>
    profileRoute(c, async () => {
      const workspaceId = c.req.param("workspaceId")!;
      await requireAccessGrantAuthorization(c, deps, workspaceId, "secrets:list");
      return c.json(await getWorkspaceCredentialProfile(deps.db, { workspaceId }));
    }),
  );

  app.put(`${PREFIX}/credential-profile`, (c) =>
    profileRoute(c, async () => {
      const workspaceId = c.req.param("workspaceId")!;
      const grant = await requireWorkspaceSettingsGrant(c, deps, workspaceId);
      requirePermission(grant, "secrets:write");
      const payload = await parseRequestJson(c, CredentialProfileInput);
      const profile = await setCredentialProfile(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        sessionId: null,
        subjectId: grant.subjectId,
        profile: payload,
      });
      return c.json({ profile });
    }),
  );

  app.get(`${PREFIX}/sessions/:sessionId/credential-profile`, (c) =>
    profileRoute(c, async () => {
      const workspaceId = c.req.param("workspaceId")!;
      const sessionId = c.req.param("sessionId")!;
      const authorization = await requireAccessGrantAuthorization(
        c,
        deps,
        workspaceId,
        "sessions:read",
      );
      requirePermission(authorization.grant, "secrets:list");
      await authorizeSession(deps, authorization.grant, sessionId, "session.read");
      return c.json(await getSessionCredentialProfile(deps.db, { workspaceId, sessionId }));
    }),
  );

  app.put(`${PREFIX}/sessions/:sessionId/credential-profile`, (c) =>
    profileRoute(c, async () => {
      const workspaceId = c.req.param("workspaceId")!;
      const sessionId = c.req.param("sessionId")!;
      const authorization = await requireAccessGrantAuthorization(
        c,
        deps,
        workspaceId,
        "sessions:control",
      );
      await authorizeSession(deps, authorization.grant, sessionId, "session.tool_policy.write");
      requirePermission(authorization.grant, "secrets:write");
      const payload = await parseRequestJson(c, CredentialProfileInput);
      await setCredentialProfile(deps.db, {
        accountId: authorization.grant.accountId,
        workspaceId,
        sessionId,
        subjectId: authorization.grant.subjectId,
        profile: payload,
      });
      return c.json(await getSessionCredentialProfile(deps.db, { workspaceId, sessionId }));
    }),
  );
}

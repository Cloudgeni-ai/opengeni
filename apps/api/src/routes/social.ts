import {
  CreateSocialConnectionRequest,
  CreateSocialPostRequest,
  OAuthStartResponse,
  OrganizationIntegrationDeniedError,
  SocialOAuthStartRequest,
} from "@opengeni/contracts";
import { withOrganizationIntegrationAcquisition } from "@opengeni/db/organization-integration-policy";
import { withDesktopAppReturnPath } from "../desktop-app-return";
import {
  createSocialConnection,
  createSocialPost,
  getSocialConnection,
  listSocialConnections,
  listSocialPosts,
  nestedPostgresSqlState,
  updateSocialConnectionCredential,
} from "@opengeni/db";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  externalActorContinuationForAuthorization,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireWorkspaceSettingsGrant,
} from "@opengeni/core";
import {
  assertPersonalConnectionOwnerPrincipal,
  isPersonalConnectionOwnerPrincipal,
  requireLegacyOAuthActor,
} from "../connection-ownership";
import type { ApiRouteDeps } from "@opengeni/core";
import { boundedLimit, isStorableDate } from "../http/common";
import { completeSocialOAuthCallback, startSocialOAuth } from "../integrations/social-oauth";
import {
  oauthBrowserBindingForStart,
  oauthCallbackBrowser,
} from "../integrations/oauth-browser-binding";
import { parseRequestBody, parseRequestJson } from "../http/request-body";
import { disconnectAuditActor } from "../http/disconnect-audit-actor";
import { errorMessage } from "@opengeni/contracts/values";

export function registerSocialRoutes(app: Hono, deps: ApiRouteDeps): void {
  const { db, settings, observability } = deps;

  app.get("/v1/workspaces/:workspaceId/social/connections", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    return c.json(
      await listSocialConnections(
        db,
        workspaceId,
        boundedLimit(c.req.query("limit")),
        grant.subjectId,
      ),
    );
  });

  // A workspace-owned social account is a workspace setting: workspace admins
  // manage it, and so does the owner of a Personal workspace.
  app.post("/v1/workspaces/:workspaceId/social/connections", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireWorkspaceSettingsGrant(c, deps, workspaceId);
    const payload = await parseRequestJson(c, CreateSocialConnectionRequest);
    try {
      return c.json(
        await withOrganizationIntegrationAcquisition(
          db,
          { accountId: grant.accountId, workspaceId },
          [payload.provider === "x" || payload.provider === "reddit" ? payload.provider : null],
          (tx) =>
            createSocialConnection(tx, {
              accountId: grant.accountId,
              workspaceId,
              provider: payload.provider,
              accountHandle: payload.accountHandle,
              accountName: payload.accountName ?? null,
              externalAccountId: payload.externalAccountId ?? null,
              status: payload.status,
              scopes: payload.scopes,
              credentialRef: payload.credentialRef ?? null,
              tokenMetadata: payload.tokenMetadata,
              metadata: payload.metadata,
            }),
        ),
        201,
      );
    } catch (error) {
      throw socialHttpException(error);
    }
  });

  // Disconnect: drop the stored OAuth credential and disable the connection.
  // The row stays (posts reference it and the audit trail needs the identity);
  // reconnecting via the OAuth flow revives it.
  app.delete("/v1/workspaces/:workspaceId/social/connections/:connectionId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    const connectionId = c.req.param("connectionId");
    const existing = await getSocialConnection(db, workspaceId, connectionId, grant.subjectId);
    if (!existing) throw new HTTPException(404, { message: "social connection not found" });
    if (existing.ownership === "workspace")
      await requireWorkspaceSettingsGrant(c, deps, workspaceId);
    const connection = await updateSocialConnectionCredential(db, {
      workspaceId,
      connectionId,
      subjectId: existing.ownership === "personal" ? grant.subjectId : null,
      credentialEncrypted: null,
      status: "disabled",
      tokenMetadata: {},
      audit: disconnectAuditActor(c, { subjectId: grant.subjectId, grant }),
    });
    if (!connection) {
      throw new HTTPException(404, { message: "social connection not found" });
    }
    return c.json(connection);
  });

  // First-party social OAuth (X / Reddit). Distinct from the MCP integrations
  // flow: providers are pinned, tokens land in social_connections, and the
  // callback is unauthenticated (browser redirect) but bound by signed state.
  app.post("/v1/workspaces/:workspaceId/social/oauth/start", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const parsed = parseRequestBody(SocialOAuthStartRequest, await c.req.json(), {
      status: 400,
      message: "invalid social OAuth start request",
    });
    const payload = parsed;
    if (payload.ownership === "workspace")
      await requireWorkspaceSettingsGrant(c, deps, workspaceId);
    const access = await requireAccessGrantAuthorization(c, deps, workspaceId, "workspace:read");
    // The contract already defaults this request to workspace ownership; an
    // explicit personal choice still needs a human who can own it.
    requireLegacyOAuthActor(access);
    const personalOwnershipAllowed = isPersonalConnectionOwnerPrincipal(access);
    if (payload.ownership === "personal") {
      assertPersonalConnectionOwnerPrincipal(access);
    }
    const grant = access.grant;
    const result = await startSocialOAuth(
      { db, settings, observability },
      {
        accountId: grant.accountId,
        workspaceId,
        subjectId: grant.subjectId,
        personalOwnershipAllowed,
        requestUrl: c.req.url,
        payload: withDesktopAppReturnPath(c, payload),
        browserBinding: oauthBrowserBindingForStart(c, settings, access, {
          externalContinuation: externalActorContinuationForAuthorization(access),
        }),
      },
    );
    return c.json(OAuthStartResponse.parse(result));
  });

  app.get("/v1/social/oauth/callback", async (c) => {
    const result = await completeSocialOAuthCallback(
      { db, settings, observability },
      {
        code: c.req.query("code"),
        state: c.req.query("state"),
        error: c.req.query("error"),
        browser: await oauthCallbackBrowser(c, deps),
        requestUrl: c.req.url,
      },
    );
    if (result.exactReturn)
      return new Response(null, { status: 302, headers: { location: result.redirectTo } });
    // The console may be served from another origin than this API.
    const redirectTo = settings.webBaseUrl
      ? new URL(result.redirectTo, settings.webBaseUrl).toString()
      : result.redirectTo;
    return c.redirect(redirectTo, 302);
  });

  app.get("/v1/workspaces/:workspaceId/social/posts", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    const since = parseSince(c.req.query("since"));
    const connectionIds = parseConnectionIds(
      c.req.query("connectionIds") ?? c.req.query("connectionId"),
    );
    return c.json(
      await listSocialPosts(db, {
        workspaceId,
        subjectId: grant.subjectId,
        ...(connectionIds?.length ? { connectionIds } : {}),
        ...(since ? { since } : {}),
        limit: boundedLimit(c.req.query("limit")),
      }),
    );
  });

  app.post("/v1/workspaces/:workspaceId/social/posts", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    // Recording a post on your own account is yours to do; a workspace-owned
    // account is a workspace setting, as when connecting it.
    const grant = await requireAccessGrant(c, deps, workspaceId, "connections:write");
    const payload = await parseRequestJson(c, CreateSocialPostRequest);
    const connection = await getSocialConnection(
      db,
      workspaceId,
      payload.connectionId,
      grant.subjectId,
    );
    if (!connection) throw new HTTPException(404, { message: "social connection not found" });
    if (connection.ownership !== "personal")
      await requireWorkspaceSettingsGrant(c, deps, workspaceId);
    const publishedAt = new Date(payload.publishedAt);
    if (!isStorableDate(publishedAt)) {
      throw new HTTPException(422, {
        message: "publishedAt must be an ISO date-time in the years 0001 to 9999",
      });
    }
    try {
      return c.json(
        await createSocialPost(db, {
          accountId: grant.accountId,
          workspaceId,
          subjectId: grant.subjectId,
          connectionId: payload.connectionId,
          externalPostId: payload.externalPostId ?? null,
          url: payload.url ?? null,
          authorHandle: payload.authorHandle ?? null,
          text: payload.text,
          publishedAt,
          metrics: payload.metrics,
          raw: payload.raw,
        }),
        201,
      );
    } catch (error) {
      throw socialHttpException(error);
    }
  });
}

function parseSince(raw: string | undefined): Date | undefined {
  if (!raw) {
    return undefined;
  }
  const since = new Date(raw);
  if (!isStorableDate(since)) {
    throw new HTTPException(422, {
      message: "since must be an ISO date-time in the years 0001 to 9999",
    });
  }
  return since;
}

function parseConnectionIds(raw: string | undefined): string[] | undefined {
  if (!raw) {
    return undefined;
  }
  const values = raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const parsed = z.array(z.string().uuid()).safeParse(values);
  if (!parsed.success) {
    throw new HTTPException(422, {
      message: "connectionIds must be a comma-separated list of UUIDs",
    });
  }
  const ids = parsed.data;
  return [...new Set(ids)];
}

function socialHttpException(error: unknown): HTTPException {
  if (error instanceof OrganizationIntegrationDeniedError) {
    return new HTTPException(403, { message: error.message, cause: error });
  }
  const message = errorMessage(error);
  if (message.includes("not found")) {
    return new HTTPException(404, { message });
  }
  if (nestedPostgresSqlState(error) === "23505") {
    return new HTTPException(409, { message: "social connection or post already exists" });
  }
  return new HTTPException(500, { message, cause: error });
}

import {
  AvailableOpenGeniSlackBots,
  buildOpenGeniSlackBotManifest,
  OpenGeniSlackAppSetup,
  OpenGeniSlackBotOrganizationAccess,
  UpdateOpenGeniSlackBotOrganizationAccess,
} from "@opengeni/contracts";
import { slackAppManifestSetupOpen, slackAppMissingSettings } from "@opengeni/config";
import {
  credentialWorkspaceLimit,
  hasPermission,
  holdsOrganizationAdministration,
  isOpenGeniSlackBotConnection,
  requireAccessContext,
  requireAccessGrant,
  requireReachWithinLimit,
  type ApiRouteDeps,
} from "@opengeni/core";
import { requireWorkspaceIntegrationAdministration } from "./connections/rules";
import {
  availableSlackBotConnectionMetadata,
  nestedPostgresSqlState,
  readOrganizationSlackBotAccess,
  setOrganizationSlackBotAccess,
  sharedOrganizationSlackBots,
} from "@opengeni/db";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { authorizeOrganizationIntegrationAdministration } from "./organization-integration-policy";
import { requestValidationError } from "../http/request-body";

/** Slack's documented link into app creation with a prefilled manifest. */
const SLACK_CREATE_APP_FROM_MANIFEST_URL = "https://api.slack.com/apps?new_app=1&manifest_json=";

export function registerSlackBotAccessRoutes(app: Hono, deps: ApiRouteDeps): void {
  const base = "/v1/workspaces/:workspaceId/connections";
  app.get(`${base}/slack-bot/app-setup`, async (context) => {
    const grant = await requireAccessGrant(
      context,
      deps,
      context.req.param("workspaceId"),
      "connections:read",
    );
    context.header("cache-control", "private, no-store");
    const closed = OpenGeniSlackAppSetup.parse({
      open: false,
      createUrl: null,
      manifest: null,
      missingSettings: [],
    });
    const settings = deps.settings;
    // Only someone who could install the bot (capabilities:manage) and
    // administers the organization sees how to create the deployment's app.
    if (
      !slackAppManifestSetupOpen(settings) ||
      !hasPermission(grant.permissions, "capabilities:manage", grant.permissionMode) ||
      !holdsOrganizationAdministration(await requireAccessContext(context, deps), grant.accountId)
    )
      return context.json(closed);
    let manifest: ReturnType<typeof buildOpenGeniSlackBotManifest>;
    try {
      // Slack calls back over https only; an install without an https public
      // address can't use a Slack app at all.
      manifest = buildOpenGeniSlackBotManifest(settings.publicBaseUrl ?? "", {
        accessMode: settings.slackAccessMode,
        botDisplayName: settings.slackBotDisplayName,
        slashCommand: settings.slackCommand,
      });
    } catch {
      return context.json(closed);
    }
    const json = JSON.stringify(manifest);
    return context.json(
      OpenGeniSlackAppSetup.parse({
        open: true,
        createUrl: `${SLACK_CREATE_APP_FROM_MANIFEST_URL}${encodeURIComponent(json)}`,
        manifest: JSON.stringify(manifest, null, 2),
        missingSettings: slackAppMissingSettings(settings),
      }),
    );
  });
  app.get(`${base}/:connectionId/slack-bot/organization-access`, async (context) => {
    const grant = await requireAccessGrant(
      context,
      deps,
      context.req.param("workspaceId"),
      "connections:read",
    );
    const connectionId = z.string().uuid().safeParse(context.req.param("connectionId"));
    if (!connectionId.success) throw new HTTPException(422, { message: "Invalid bot connection" });
    context.header("cache-control", "private, no-store");
    try {
      return context.json(
        OpenGeniSlackBotOrganizationAccess.parse(
          await readOrganizationSlackBotAccess(deps.db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            connectionId: connectionId.data,
          }),
        ),
      );
    } catch (error) {
      if (nestedPostgresSqlState(error) === "42501")
        throw new HTTPException(404, { message: "Local bot installation unavailable" });
      throw error;
    }
  });
  app.get(`${base}/slack-bot/available`, async (context) => {
    const grant = await requireAccessGrant(
      context,
      deps,
      context.req.param("workspaceId"),
      "connections:read",
    );
    context.header("cache-control", "private, no-store");
    const [connections, shares] = await Promise.all([
      availableSlackBotConnectionMetadata(deps.db, grant),
      sharedOrganizationSlackBots(deps.db, grant),
    ]);
    return context.json(
      AvailableOpenGeniSlackBots.parse({
        connections: connections.filter(
          (connection) =>
            connection.status === "active" && isOpenGeniSlackBotConnection(connection),
        ),
        organizationSharedConnectionIds: shares.map((share) => share.connectionId),
      }),
    );
  });
  app.put(`${base}/:connectionId/slack-bot/organization-access`, async (context) => {
    const grant = await requireAccessGrant(
      context,
      deps,
      context.req.param("workspaceId"),
      "connections:write",
    );
    // Sharing the workspace's Slack bot with the organization is a settings action.
    requireWorkspaceIntegrationAdministration(grant);
    const connectionId = z.string().uuid().safeParse(context.req.param("connectionId"));
    const request = UpdateOpenGeniSlackBotOrganizationAccess.safeParse(
      await context.req.json().catch(() => null),
    );
    if (!connectionId.success)
      throw new HTTPException(422, { message: "Invalid bot access setting" });
    if (!request.success)
      throw requestValidationError(request.error, "body", {
        status: 422,
        message: "Invalid bot access setting",
      });
    context.header("cache-control", "private, no-store");
    try {
      // A key or agent limited to selected workspaces only changes sharing
      // that stays in them, before and after.
      const limit = credentialWorkspaceLimit(await requireAccessContext(context, deps));
      if (limit.kind !== "all") {
        const stored = await readOrganizationSlackBotAccess(deps.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          connectionId: connectionId.data,
        });
        // Omitted workspaces keep the chosen ones, as the database does.
        const requested = { workspaceIds: stored.workspaceIds, ...request.data };
        for (const sharing of [stored, requested])
          requireReachWithinLimit(
            limit,
            sharing.enabled ? (sharing.workspaceIds ?? null) : [],
            "This Slack bot",
          );
      }
      const result = await setOrganizationSlackBotAccess(
        deps.db,
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          connectionId: connectionId.data,
          enabled: request.data.enabled,
          ...(request.data.workspaceIds !== undefined
            ? { workspaceIds: request.data.workspaceIds }
            : {}),
        },
        () => authorizeOrganizationIntegrationAdministration(context, deps, grant.accountId, true),
      );
      return context.json(OpenGeniSlackBotOrganizationAccess.parse(result));
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      if (nestedPostgresSqlState(error) === "42501")
        throw new HTTPException(403, {
          message: "Organization administrator and a verified local bot installation required",
        });
      throw error;
    }
  });
}

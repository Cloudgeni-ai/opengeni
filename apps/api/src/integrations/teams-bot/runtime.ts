import type { App } from "@microsoft/teams.apps";
import type { ApiRouteDeps } from "@opengeni/core";
import { getOwnTeamsLink, getWorkspaceTeamsInstallation, teamsDeliveryStatus } from "@opengeni/db";
import { teamsBotConfigured, teamsTenantEnabled } from "../teams-protocol";
import { handleTeamsActivity } from "./activity";
import { ENDPOINT } from "./context";

const runtimes = new WeakMap<ApiRouteDeps, Promise<App>>();

export async function runtime(deps: ApiRouteDeps): Promise<App> {
  let pending = runtimes.get(deps);
  if (!pending) {
    pending = (async () => {
      const { App } = await import("@microsoft/teams.apps");
      const app = new App({
        clientId: deps.settings.teamsBotClientId!,
        clientSecret: deps.settings.teamsBotClientSecret!,
        tenantId: deps.settings.teamsBotTenantId!,
        client: { timeout: 20_000 },
        messagingEndpoint: ENDPOINT,
        httpServerAdapter: {
          registerRoute() {
            /* Hono owns the HTTP listener. */
          },
        },
      });
      await app.initialize();
      // The SDK invokes this only after validating the Connector JWT, audience,
      // issuer, expiry and service URL. Never pass a pre-authenticated request token.
      app.server.onRequest = async ({ body }) => handleTeamsActivity(deps, app, body);
      return app;
    })();
    runtimes.set(deps, pending);
  }
  return pending;
}

export async function status(deps: ApiRouteDeps, workspaceId: string, subjectId: string) {
  const i = await getWorkspaceTeamsInstallation(deps.db, workspaceId);
  const configured = teamsBotConfigured(deps.settings);
  const enabled = i
    ? teamsTenantEnabled(deps.settings, i.tenant_id)
    : deps.settings.teamsBotEnabled || deps.settings.teamsBotAllowedTenantIds.length > 0;
  return {
    enabled,
    configured,
    appName: deps.settings.teamsAppName,
    // People's 1:1 chats can start work in other workspaces of the organization.
    workspaceRouting: deps.settings.teamsWorkspaceRoutingEnabled,
    setupAvailable:
      configured &&
      enabled &&
      (deps.settings.teamsBotSetupAdminIds.length > 0 ||
        deps.settings.teamsBotSelfServeSetupEnabled),
    installation: i
      ? { tenantId: i.tenant_id, workspaceId: i.workspace_id, active: i.active }
      : null,
    delivery: i
      ? await teamsDeliveryStatus(deps.db, i, subjectId)
      : { pending: 0, unknown: 0, failed: 0 },
    linked: Boolean(i?.active && (await getOwnTeamsLink(deps.db, i, subjectId))),
  };
}

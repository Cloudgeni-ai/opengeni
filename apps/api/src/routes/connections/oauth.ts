import { parseConnectResultPageTextJson } from "@opengeni/config";
import {
  ApiIntegrationOAuthStartRequest,
  CustomApiOAuthStartRequest,
  IntegrationClientMetadata,
  ListCustomApiOAuthAppsResponse,
  OAuthStartRequest,
  OAuthStartResponse,
  SaveCustomApiOAuthAppRequest,
} from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  externalActorContinuationForAuthorization,
  requireAccessGrant,
  requireAccessGrantAuthorization,
} from "@opengeni/core";
import {
  CustomApiOAuthAppVersionConflictError,
  deleteCustomApiOAuthApp,
  getCustomApiOAuthApp,
  listCustomApiOAuthApps,
  saveCustomApiOAuthApp,
} from "@opengeni/db";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  isPersonalConnectionOwnerPrincipal,
  requireProviderConsentInBrowser,
} from "../../connection-ownership";
import { withDesktopAppReturnPath } from "../../desktop-app-return";
import { parseRequestBody, parseRequestJson } from "../../http/request-body";
import {
  completeCustomApiOAuth,
  customApiOAuthAppSaveInput,
  customApiOAuthAppView,
  customApiOAuthRedirectUri,
  customApiProviderDomain,
  isCustomApiOAuthState,
  requireCustomApiAllowed,
  startCustomApiOAuth,
} from "../../integrations/custom-api-oauth";
import {
  MICROSOFT_ADMIN_CONSENT_STATE,
  microsoftAdminConsentResultPage,
} from "../../integrations/microsoft-admin-consent";
import {
  oauthBrowserBindingForStart,
  oauthCallbackBrowser,
} from "../../integrations/oauth-browser-binding";
import { completeMcpOAuthCallback } from "../../integrations/oauth-client/callback";
import { integrationBaseUrl } from "../../integrations/oauth-client/state";
import { startMcpOAuth } from "../../integrations/oauth-client/start";
import { isOAuthStateReferenceFor } from "../../integrations/oauth-state-reference";
import {
  completeApiIntegrationProviderOAuth,
  isApiIntegrationProviderOAuthState,
  startApiIntegrationProviderOAuth,
} from "../../integrations/provider-oauth";
import type { ConnectionRouteHelpers } from "./rules";

export function registerConnectionOAuthRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  helpers: ConnectionRouteHelpers,
): void {
  const { db, settings, observability } = deps;
  const { assertIntegrationsEnabled } = helpers;
  app.post("/v1/workspaces/:workspaceId/connections/oauth/start", async (c) => {
    assertIntegrationsEnabled();
    const workspaceId = c.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(c, deps, workspaceId, "connections:write");
    requireProviderConsentInBrowser(access);
    const grant = access.grant;
    const parsed = parseRequestBody(OAuthStartRequest, await c.req.json(), {
      status: 400,
      message: "invalid OAuth start request",
    });
    const payload = withDesktopAppReturnPath(c, parsed);
    const result = await startMcpOAuth(
      { db, settings, observability, oauthStartDeadlineMs: deps.oauthStartDeadlineMs },
      {
        ...(externalActorContinuationForAuthorization(access)
          ? { externalContinuation: externalActorContinuationForAuthorization(access)! }
          : {}),
        accountId: grant.accountId,
        workspaceId,
        subjectId: grant.subjectId,
        personalOwnershipAllowed: isPersonalConnectionOwnerPrincipal(access),
        browserBinding: oauthBrowserBindingForStart(c, settings, access, {
          externalContinuation: externalActorContinuationForAuthorization(access),
        }),
        requestUrl: c.req.url,
        payload,
      },
    );
    return c.json(OAuthStartResponse.parse(result));
  });

  app.post("/v1/workspaces/:workspaceId/integrations/oauth/start", async (c) => {
    assertIntegrationsEnabled();
    const workspaceId = c.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(c, deps, workspaceId, "connections:write");
    requireProviderConsentInBrowser(access);
    const grant = access.grant;
    const parsed = parseRequestBody(ApiIntegrationOAuthStartRequest, await c.req.json(), {
      status: 400,
      message: "invalid Integration OAuth start request",
    });
    return c.json(
      OAuthStartResponse.parse(
        await startApiIntegrationProviderOAuth(deps, {
          ...(externalActorContinuationForAuthorization(access)
            ? { externalContinuation: externalActorContinuationForAuthorization(access)! }
            : {}),
          accountId: grant.accountId,
          workspaceId,
          subjectId: grant.subjectId,
          personalOwnershipAllowed: isPersonalConnectionOwnerPrincipal(access),
          browserBinding: oauthBrowserBindingForStart(c, settings, access, {
            externalContinuation: externalActorContinuationForAuthorization(access),
          }),
          requestUrl: c.req.url,
          payload: withDesktopAppReturnPath(c, parsed),
        }),
      ),
    );
  });

  // Custom API sign-in (docs/capabilities.md, "Custom API sign-in"): an
  // administrator sets up the API's own OAuth app; members sign in with it.
  app.get("/v1/workspaces/:workspaceId/integrations/custom-oauth-apps", async (c) => {
    assertIntegrationsEnabled();
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    const redirectUri = customApiOAuthRedirectUri(settings, c.req.url);
    const apps = await listCustomApiOAuthApps(db, { accountId: grant.accountId, workspaceId });
    return c.json(
      ListCustomApiOAuthAppsResponse.parse({
        apps: apps.map((stored) => customApiOAuthAppView(stored, redirectUri)),
        redirectUri,
      }),
    );
  });

  app.put(
    "/v1/workspaces/:workspaceId/integrations/custom-oauth-apps/:providerDomain",
    async (c) => {
      assertIntegrationsEnabled();
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "capabilities:manage");
      const providerDomain = customApiProviderDomain(
        decodeURIComponent(c.req.param("providerDomain")),
      );
      const payload = await parseRequestJson(c, SaveCustomApiOAuthAppRequest);
      await requireCustomApiAllowed(db, grant);
      const existing = await getCustomApiOAuthApp(db, {
        accountId: grant.accountId,
        workspaceId,
        providerDomain,
      });
      try {
        const saved = await saveCustomApiOAuthApp(
          db,
          customApiOAuthAppSaveInput(settings, {
            accountId: grant.accountId,
            workspaceId,
            subjectId: grant.subjectId,
            providerDomain,
            payload,
            existing,
          }),
        );
        return c.json(
          customApiOAuthAppView(saved, customApiOAuthRedirectUri(settings, c.req.url)),
          payload.expectedVersion === undefined ? 201 : 200,
        );
      } catch (error) {
        if (error instanceof CustomApiOAuthAppVersionConflictError)
          throw new HTTPException(409, { message: error.message });
        throw error;
      }
    },
  );

  app.delete(
    "/v1/workspaces/:workspaceId/integrations/custom-oauth-apps/:providerDomain",
    async (c) => {
      assertIntegrationsEnabled();
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "capabilities:manage");
      const providerDomain = customApiProviderDomain(
        decodeURIComponent(c.req.param("providerDomain")),
      );
      const expectedVersion = Number(c.req.query("expectedVersion"));
      if (!Number.isInteger(expectedVersion) || expectedVersion < 1)
        throw new HTTPException(400, { message: "expectedVersion is required" });
      try {
        await deleteCustomApiOAuthApp(db, {
          accountId: grant.accountId,
          workspaceId,
          providerDomain,
          expectedVersion,
          subjectId: grant.subjectId,
        });
      } catch (error) {
        if (error instanceof CustomApiOAuthAppVersionConflictError)
          throw new HTTPException(409, { message: error.message });
        throw error;
      }
      return c.body(null, 204);
    },
  );

  app.post("/v1/workspaces/:workspaceId/integrations/custom-oauth/start", async (c) => {
    assertIntegrationsEnabled();
    const workspaceId = c.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(c, deps, workspaceId, "connections:write");
    requireProviderConsentInBrowser(access);
    const grant = access.grant;
    const parsed = parseRequestBody(CustomApiOAuthStartRequest, await c.req.json(), {
      status: 400,
      message: "invalid custom API sign-in request",
    });
    const externalContinuation = externalActorContinuationForAuthorization(access);
    return c.json(
      OAuthStartResponse.parse(
        await startCustomApiOAuth(deps, {
          ...(externalContinuation ? { externalContinuation } : {}),
          accountId: grant.accountId,
          workspaceId,
          subjectId: grant.subjectId,
          personalOwnershipAllowed: isPersonalConnectionOwnerPrincipal(access),
          browserBinding: oauthBrowserBindingForStart(c, settings, access, {
            externalContinuation,
          }),
          requestUrl: c.req.url,
          payload: withDesktopAppReturnPath(c, parsed),
        }),
      ),
    );
  });

  app.get("/v1/integrations/oauth/callback", async (c) => {
    assertIntegrationsEnabled();
    // An administrator returning from an approval link derived from a
    // Microsoft sign-in that uses this callback, not a connect attempt.
    // A plain approval link (as in the setup guide) carries no state; Microsoft
    // still returns admin_consent or the tenant, which no sign-in has.
    if (
      c.req.query("state") === MICROSOFT_ADMIN_CONSENT_STATE ||
      (!c.req.query("state") &&
        !c.req.query("code") &&
        (c.req.query("admin_consent") !== undefined || c.req.query("tenant") !== undefined))
    )
      return microsoftAdminConsentResultPage(
        {
          adminConsent: c.req.query("admin_consent"),
          error: c.req.query("error"),
        },
        parseConnectResultPageTextJson(settings.connectResultPageTextJson),
      );
    const input = {
      ...(c.req.query("code") ? { code: c.req.query("code") } : {}),
      ...(c.req.query("state") ? { state: c.req.query("state") } : {}),
      ...(c.req.query("error") ? { error: c.req.query("error") } : {}),
      ...(c.req.query("error_description")
        ? { errorDescription: c.req.query("error_description") }
        : {}),
      browser: await oauthCallbackBrowser(c, deps),
      requestUrl: c.req.url,
    };
    // Both flows return here. A reference names its flow, so this routes
    // without reading the state back; the chosen flow resolves it inside its
    // own deadline and failure handling. A full state from before references
    // is told apart by its own signature and kind.
    const result =
      isOAuthStateReferenceFor(input.state, settings, "provider") ||
      isApiIntegrationProviderOAuthState(input.state, settings)
        ? await completeApiIntegrationProviderOAuth(deps, input)
        : await completeMcpOAuthCallback(
            {
              db,
              settings,
              observability,
              oauthCallbackDeadlineMs: deps.oauthCallbackDeadlineMs,
              mcpServerLogoStorage: deps.objectStorage,
            },
            input,
          );
    if ("exactReturn" in result && result.exactReturn)
      return new Response(null, { status: 302, headers: { Location: result.redirectTo } });
    const redirectTo = settings.webBaseUrl
      ? new URL(result.redirectTo, settings.webBaseUrl).toString()
      : result.redirectTo;
    return c.redirect(redirectTo, 302);
  });

  app.get("/v1/integrations/provider-oauth/callback", async (c) => {
    assertIntegrationsEnabled();
    // An administrator returning from the Microsoft approval link, not a connect attempt.
    // A plain approval link (as in the setup guide) carries no state; Microsoft
    // still returns admin_consent or the tenant, which no sign-in has.
    if (
      c.req.query("state") === MICROSOFT_ADMIN_CONSENT_STATE ||
      (!c.req.query("state") &&
        !c.req.query("code") &&
        (c.req.query("admin_consent") !== undefined || c.req.query("tenant") !== undefined))
    )
      return microsoftAdminConsentResultPage(
        {
          adminConsent: c.req.query("admin_consent"),
          error: c.req.query("error"),
        },
        parseConnectResultPageTextJson(settings.connectResultPageTextJson),
      );
    // A custom API sign-in returns here too; its state reference names its flow.
    const state = c.req.query("state");
    if (
      isOAuthStateReferenceFor(state, settings, "custom_api") ||
      isCustomApiOAuthState(state, settings)
    ) {
      const custom = await completeCustomApiOAuth(deps, {
        ...(c.req.query("code") ? { code: c.req.query("code") } : {}),
        ...(state ? { state } : {}),
        ...(c.req.query("error") ? { error: c.req.query("error") } : {}),
        browser: await oauthCallbackBrowser(c, deps),
        requestUrl: c.req.url,
      });
      return c.redirect(custom.redirectTo, 302);
    }
    const result = await completeApiIntegrationProviderOAuth(deps, {
      ...(c.req.query("code") ? { code: c.req.query("code") } : {}),
      ...(c.req.query("state") ? { state: c.req.query("state") } : {}),
      ...(c.req.query("error") ? { error: c.req.query("error") } : {}),
      ...(c.req.query("error_description")
        ? { errorDescription: c.req.query("error_description") }
        : {}),
      browser: await oauthCallbackBrowser(c, deps),
      requestUrl: c.req.url,
    });
    if (result.exactReturn)
      return new Response(null, { status: 302, headers: { Location: result.redirectTo } });
    return c.redirect(result.redirectTo, 302);
  });

  app.get("/v1/integrations/oauth/client-metadata.json", (c) => {
    const baseUrl = integrationBaseUrl(settings.publicBaseUrl, c.req.url);
    const metadataUrl = `${baseUrl}/v1/integrations/oauth/client-metadata.json`;
    return c.json(
      IntegrationClientMetadata.parse({
        client_id: metadataUrl,
        client_name: "Opengeni",
        redirect_uris: [`${baseUrl}/v1/integrations/oauth/callback`],
        token_endpoint_auth_method: "none",
        // The JWT bearer grant redeems the ID-JAGs an organization's Opengeni
        // issuer signs (auto-connect organization connectors).
        grant_types: [
          "authorization_code",
          "refresh_token",
          "urn:ietf:params:oauth:grant-type:jwt-bearer",
        ],
        response_types: ["code"],
      }),
    );
  });
}

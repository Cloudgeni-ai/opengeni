import type { OpenGeniClient } from "./client";
import type {
  CustomApiOAuthApp,
  CustomApiOAuthStartRequest,
  ListCustomApiOAuthAppsResponse,
  OAuthStartResponse,
  SaveCustomApiOAuthAppRequest,
} from "./types";

/**
 * A custom API's own OAuth 2.0 sign-in app, configured by a workspace
 * administrator per API provider domain, and the sign-in members start with
 * it (docs/capabilities.md, "Custom API sign-in"). A separate entry point,
 * like `@opengeni/sdk/teams`, so pages that never manage custom API sign-in
 * don't load these calls with the client.
 */
type Requests = Pick<OpenGeniClient, "requestJson" | "requestVoid">;

/** The workspace's apps and the redirect URI to register. Client secrets are never returned. */
export function listCustomApiOAuthApps(
  client: Requests,
  workspaceId: string,
): Promise<ListCustomApiOAuthAppsResponse> {
  return client.requestJson<ListCustomApiOAuthAppsResponse>(
    "GET",
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/integrations/custom-oauth-apps`,
  );
}

/**
 * Create, or update with `expectedVersion`, the app members use to sign in to
 * one custom API provider domain. Requires `capabilities:manage`.
 */
export function saveCustomApiOAuthApp(
  client: Requests,
  workspaceId: string,
  providerDomain: string,
  request: SaveCustomApiOAuthAppRequest,
): Promise<CustomApiOAuthApp> {
  return client.requestJson<CustomApiOAuthApp>(
    "PUT",
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/integrations/custom-oauth-apps/${encodeURIComponent(providerDomain)}`,
    request,
  );
}

/**
 * Remove a custom API's sign-in app. Members' Connections keep their current
 * access token until it expires; refresh then fails and they sign in again.
 */
export function deleteCustomApiOAuthApp(
  client: Requests,
  workspaceId: string,
  providerDomain: string,
  expectedVersion: number,
): Promise<void> {
  return client.requestVoid(
    "DELETE",
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/integrations/custom-oauth-apps/${encodeURIComponent(providerDomain)}?expectedVersion=${encodeURIComponent(String(expectedVersion))}`,
  );
}

/** Start a signed PKCE sign-in to a custom API through its configured app. */
export function startCustomApiOAuth(
  client: Requests,
  workspaceId: string,
  request: CustomApiOAuthStartRequest,
): Promise<OAuthStartResponse> {
  return client.requestJson<OAuthStartResponse>(
    "POST",
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/integrations/custom-oauth/start`,
    request,
  );
}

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
 * it. A separate entry point like `teamsApi`, so pages that never manage
 * custom API sign-in don't load it with the client.
 */
export function customApiOAuthApi(
  client: Pick<OpenGeniClient, "requestJson" | "requestVoid">,
  workspaceId: string,
) {
  const ws = encodeURIComponent(workspaceId);
  // Whole literal paths, so the public API surface maps each call to its route.
  const appPath = (providerDomain: string) =>
    `/v1/workspaces/${ws}/integrations/custom-oauth-apps/${encodeURIComponent(providerDomain)}`;
  return {
    /** The workspace's apps and the redirect URI to register. Client secrets are never returned. */
    listApps: () =>
      client.requestJson<ListCustomApiOAuthAppsResponse>(
        "GET",
        `/v1/workspaces/${ws}/integrations/custom-oauth-apps`,
      ),
    /**
     * Create, or update with `expectedVersion`, the app members use to sign in
     * to one provider domain. Requires `capabilities:manage`.
     */
    saveApp: (providerDomain: string, request: SaveCustomApiOAuthAppRequest) =>
      client.requestJson<CustomApiOAuthApp>("PUT", appPath(providerDomain), request),
    /**
     * Remove an app. Members' Connections keep their current access token
     * until it expires; refresh then fails and they sign in again.
     */
    deleteApp: (providerDomain: string, expectedVersion: number) =>
      client.requestVoid(
        "DELETE",
        `${appPath(providerDomain)}?expectedVersion=${encodeURIComponent(String(expectedVersion))}`,
      ),
    /** Start a signed PKCE sign-in to a custom API through its configured app. */
    startSignIn: (request: CustomApiOAuthStartRequest) =>
      client.requestJson<OAuthStartResponse>(
        "POST",
        `/v1/workspaces/${ws}/integrations/custom-oauth/start`,
        request,
      ),
  };
}

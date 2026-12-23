import type { Settings } from "@opengeni/config";
import { type ConnectionOAuthClient, ownConnectionOAuthClient } from "@opengeni/db";
import { OAUTH_MAX_RESPONSE_BYTES, readResponseJsonBounded } from "@opengeni/network";
import { Buffer } from "node:buffer";
import { builtInOAuthProfileFor } from "../oauth-profiles";
import { OAuthCallbackStageError } from "./callback-deadline";
import { fetchOAuth, oauthErrorFromResponse } from "./start-deadline";
import { type OAuthClientRegistration, type OAuthStatePayload, type TokenResponse } from "./types";
import { nonEmptyText } from "@opengeni/contracts/values";

export async function exchangeAuthorizationCode(
  settings: Settings,
  input: {
    code: string;
    verifier: string;
    redirectUri: string;
    resource: string;
    resourceParameterSupported: boolean;
    tokenEndpoint: string;
    client: OAuthClientRegistration;
    signal: AbortSignal;
  },
): Promise<TokenResponse> {
  const body = new URLSearchParams();
  body.set("grant_type", "authorization_code");
  body.set("code", input.code);
  body.set("redirect_uri", input.redirectUri);
  body.set("code_verifier", input.verifier);
  if (input.resourceParameterSupported) {
    body.set("resource", input.resource);
  }
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  if (input.client.clientSecret && input.client.tokenEndpointAuthMethod === "client_secret_post") {
    body.set("client_id", input.client.clientId);
    body.set("client_secret", input.client.clientSecret);
  } else if (
    input.client.clientSecret &&
    input.client.tokenEndpointAuthMethod === "client_secret_basic"
  ) {
    headers.authorization = `Basic ${Buffer.from(`${input.client.clientId}:${input.client.clientSecret}`).toString("base64")}`;
  } else {
    body.set("client_id", input.client.clientId);
  }
  const response = await fetchOAuth(input.tokenEndpoint, settings, {
    method: "POST",
    headers,
    body,
    signal: input.signal,
  });
  if (!response.ok) {
    const oauthError = await oauthErrorFromResponse(response, input.signal);
    throw new OAuthCallbackStageError(
      "token_exchange",
      oauthError ?? "token_exchange_failed",
      new Error(`OAuth token endpoint returned HTTP ${response.status}`),
    );
  }
  const payload = await readResponseJsonBounded<Record<string, unknown>>(
    response,
    OAUTH_MAX_RESPONSE_BYTES,
    "OAuth token response",
    { signal: input.signal },
  );
  const accessToken = nonEmptyText(payload.access_token);
  if (!accessToken) {
    throw new Error("OAuth token response did not include access_token");
  }
  return {
    accessToken,
    tokenType: nonEmptyText(payload.token_type) ?? "Bearer",
    expiresAt: expiresAtFromTokenResponse(payload),
    raw: payload,
    ...(nonEmptyText(payload.refresh_token)
      ? { refreshToken: nonEmptyText(payload.refresh_token)! }
      : {}),
    ...(nonEmptyText(payload.scope) ? { scopeText: nonEmptyText(payload.scope)! } : {}),
  };
}

export function credentialBundle(
  token: TokenResponse,
  state: OAuthStatePayload,
  client: OAuthClientRegistration,
): Record<string, unknown> {
  return {
    access_token: token.accessToken,
    ...(token.refreshToken ? { refresh_token: token.refreshToken } : {}),
    token_type: token.tokenType,
    ...(token.expiresAt ? { expires_at: token.expiresAt.toISOString() } : {}),
    resource: state.resource,
    resource_parameter_supported: state.resourceParameterSupported,
    mcp_url: state.mcpUrl,
    ...(token.scopeText
      ? { scope: token.scopeText }
      : state.authorizeScopes.length
        ? { scope: state.authorizeScopes.join(" ") }
        : {}),
    token_endpoint: state.tokenEndpoint,
    ...(builtInOAuthProfileFor(state)?.sendScopeOnRefresh && state.authorizeScopes.length
      ? { refresh_scope: state.authorizeScopes.join(" ") }
      : {}),
    client_id: client.clientId,
    // The connection's own client keeps its secret here. A configured
    // client's secret and auth method stay in settings: refresh reads them
    // through the connection's oauth_client binding.
    ...(client.method !== "operator" && client.clientSecret
      ? {
          client_secret: client.clientSecret,
          token_endpoint_auth_method: client.tokenEndpointAuthMethod,
        }
      : {}),
  };
}

/** The client a connection saved by this callback refreshes with. */
export function connectionOAuthClient(
  state: OAuthStatePayload,
  client: OAuthClientRegistration,
): ConnectionOAuthClient {
  if (client.method !== "operator") {
    return ownConnectionOAuthClient({
      clientId: client.clientId,
      tokenEndpoint: state.tokenEndpoint,
    });
  }
  if (!client.operatorKey) {
    throw new Error("operator OAuth client has no configured key");
  }
  return {
    source: "operator",
    key: client.operatorKey,
    clientId: client.clientId,
    tokenEndpoint: state.tokenEndpoint,
  };
}

function expiresAtFromTokenResponse(payload: Record<string, unknown>): Date | null {
  const expiresAt = nonEmptyText(payload.expires_at);
  if (expiresAt) {
    const parsed = new Date(expiresAt);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const expiresIn =
    typeof payload.expires_in === "number" ? payload.expires_in : Number(payload.expires_in);
  if (Number.isFinite(expiresIn) && expiresIn > 0) {
    return new Date(Date.now() + expiresIn * 1000);
  }
  return null;
}

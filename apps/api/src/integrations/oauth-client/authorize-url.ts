import type { Settings } from "@opengeni/config";
import { createHash, randomBytes } from "node:crypto";
import type { OAuthProviderProfile } from "../oauth-profiles";
import { oauthEndpointUrl } from "./endpoints";

/**
 * The profile's authorize parameters. Reconnecting an account whose verified
 * email the profile names signs in exactly that account: `login_hint` with
 * the profile's reconnect prompt, so the provider does not pick another
 * account the browser is signed in to. Exported for tests.
 */
export function authorizeParamsFor(
  profile: Pick<OAuthProviderProfile, "extraAuthorizeParams" | "reconnectLoginHint">,
  reconnecting: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, string>> | undefined {
  const hint = profile.reconnectLoginHint;
  const email = hint && reconnecting ? reconnecting[hint.metadataKey] : undefined;
  const accountId =
    hint?.accountIdKey && reconnecting ? reconnecting[hint.accountIdKey] : undefined;
  if (hint && typeof accountId === "string" && /^[\w.-]{1,255}$/u.test(accountId))
    return { ...profile.extraAuthorizeParams, prompt: hint.prompt, login_hint: accountId };
  if (!hint || typeof email !== "string" || !/^[^\s@]+@[^\s@]+$/u.test(email)) {
    return profile.extraAuthorizeParams;
  }
  return { ...profile.extraAuthorizeParams, prompt: hint.prompt, login_hint: email };
}

export function buildAuthorizationUrl(input: {
  endpoint: string;
  settings: Settings;
  clientId: string;
  redirectUri: string;
  state: string;
  resource: string;
  verifier: string;
  scopes: string[];
  resourceParameterSupported: boolean;
  /** Profile-declared extra authorize parameters, applied last. */
  extraParams?: Readonly<Record<string, string>> | undefined;
}): string {
  const endpoint = oauthEndpointUrl(input.endpoint, input.settings, "OAuth authorization endpoint");
  const url = new URL(endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("state", input.state);
  if (input.resourceParameterSupported) {
    // Suppressing RFC 8707 is a profile fact (Google's endpoints reject the
    // parameter); any provider-specific replacement parameters, such as
    // Google's offline-consent options, are that profile's
    // `extraAuthorizeParams` rather than behavior implied by the suppression.
    url.searchParams.set("resource", input.resource);
  }
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("code_challenge", pkceChallenge(input.verifier));
  if (input.scopes.length > 0) {
    url.searchParams.set("scope", input.scopes.join(" "));
  }
  for (const [name, value] of Object.entries(input.extraParams ?? {})) {
    // Defense in depth behind the schema/curation validation: an extra
    // parameter can never displace a security parameter the client already
    // set (state, PKCE, scope, resource, redirect_uri, ...).
    if (!url.searchParams.has(name)) {
      url.searchParams.set(name, value);
    }
  }
  return url.toString();
}

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function randomPkceVerifier(): string {
  return randomBytes(32).toString("base64url");
}

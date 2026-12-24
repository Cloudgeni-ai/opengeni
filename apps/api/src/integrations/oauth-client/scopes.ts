import {
  DEFAULT_OAUTH_PROFILE,
  type OAuthProviderProfile,
  builtInOAuthProfileFor,
} from "../oauth-profiles";
import { uniqueStrings } from "@opengeni/contracts/values";

function chooseAuthorizeScopes(
  requested: string[] | undefined,
  challenged: string[] | undefined,
  supported: string[],
): string[] {
  if (requested?.length) {
    return uniqueStrings(requested);
  }
  if (challenged?.length) {
    return uniqueStrings(challenged);
  }
  return uniqueStrings(supported);
}

export function chooseMcpAuthorizeScopes(input: {
  mcpUrl: string;
  requested: string[] | undefined;
  challenged: string[] | undefined;
  supported: string[];
  authorizationServerScopesSupported?: string[];
  reconnectGrantedScopes?: readonly string[];
}): string[] {
  const profile = builtInOAuthProfileFor({ mcpUrl: input.mcpUrl }) ?? DEFAULT_OAUTH_PROFILE;
  return chooseProfileAuthorizeScopes(profile, input);
}

export function chooseProfileAuthorizeScopes(
  profile: OAuthProviderProfile,
  input: {
    requested: string[] | undefined;
    challenged: string[] | undefined;
    supported: string[];
    authorizationServerScopesSupported?: string[];
    /** The existing account's grants; present only when reconnecting it. */
    reconnectGrantedScopes?: readonly string[];
  },
): string[] {
  // Reviewed profiles keep their exact scope contract. A generic long-running
  // connector also needs the AS-advertised refresh grant: the MCP resource's
  // challenge often advertises only its resource permission (e.g. mcp:use).
  if (profile.requestedScopes) {
    const incremental = profile.incrementalScopes;
    if (!incremental || !input.reconnectGrantedScopes) return [...profile.requestedScopes];
    // Keep what the account already holds and add what the reconnect asked
    // for, both bounded by the reviewed list; a first connection never widens.
    const wanted = new Set([...input.reconnectGrantedScopes, ...(input.requested ?? [])]);
    return uniqueStrings([
      ...profile.requestedScopes,
      ...incremental.filter((scope) => wanted.has(scope)),
    ]);
  }
  // A fixed authorization server serves many resources with one client: the
  // grant is always exactly the profile's scopes for this resource, so a
  // caller can never point the client at another resource or API.
  if (profile.fixedAuthorizationServer) {
    return input.authorizationServerScopesSupported?.includes("offline_access")
      ? uniqueStrings([...input.supported, "offline_access"])
      : uniqueStrings(input.supported);
  }
  // Reconnecting with more access (step-up) keeps what the account already
  // holds: asking for only the new scope would narrow the account's grant.
  const stepUp = input.reconnectGrantedScopes && input.requested?.length;
  const scopes = stepUp
    ? uniqueStrings([
        ...(input.reconnectGrantedScopes?.length
          ? input.reconnectGrantedScopes
          : chooseAuthorizeScopes(undefined, input.challenged, input.supported)),
        ...(input.requested ?? []),
      ])
    : chooseAuthorizeScopes(input.requested, input.challenged, input.supported);
  return input.authorizationServerScopesSupported?.includes("offline_access")
    ? uniqueStrings([...scopes, "offline_access"])
    : scopes;
}

/**
 * Added access a reconnect asks for that the account doesn't hold yet, when
 * it is actually requested from the provider. Empty for a plain reconnect.
 */
export function stepUpScopesFor(
  requested: readonly string[] | undefined,
  held: readonly string[] | undefined,
  authorizeScopes: readonly string[],
): { stepUpScopes?: string[] } {
  if (!held || !requested?.length) return {};
  const added = uniqueStrings(
    requested.filter((scope) => !held.includes(scope) && authorizeScopes.includes(scope)),
  );
  return added.length ? { stepUpScopes: added } : {};
}

/**
 * Scopes a full-grant profile asked for that the provider left out: its fixed
 * list, plus the added access this sign-in asked for (a step-up). A person
 * who unticks the added access on the consent page gets a failed attempt
 * with the account unchanged, not an "allowed" that still can't act. A plain
 * reconnect asks for no added access, so a narrower grant is accepted.
 */
export function missingRequiredScopes(
  profile: Pick<
    OAuthProviderProfile,
    "fullRequestedScopesRequired" | "requestedScopes" | "incrementalScopes"
  >,
  asked: readonly string[],
  granted: readonly string[],
): string[] {
  if (!profile.fullRequestedScopesRequired) return [];
  const incremental = new Set(profile.incrementalScopes ?? []);
  const required = uniqueStrings([
    ...(profile.requestedScopes ?? []),
    ...asked.filter((scope) => incremental.has(scope)),
  ]);
  return required.filter((scope) => !granted.includes(scope));
}

export function grantedScopes(
  scopeText: string | undefined,
  fallback: string[],
  profile?: OAuthProviderProfile | null,
): string[] {
  if (profile?.reportedScopesRequired && !scopeText) return [];
  if (profile?.normalizeGrantedScopes) return profile.normalizeGrantedScopes(scopeText ?? fallback);
  if (scopeText) {
    return uniqueStrings(scopeText.split(/\s+/).filter(Boolean));
  }
  return fallback;
}

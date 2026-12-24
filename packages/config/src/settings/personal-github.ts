import {
  normalizePersonalGitHubScopes,
  personalGitHubTokenScopesAccepted,
} from "@opengeni/contracts/personal-github";
import type { Settings } from "./schema";

/** Return only a credential-free HTTP(S) origin. Reject path, user-info, query,
 * and fragment input instead of reflecting it into callbacks or evidence. */
export function canonicalPublicOrigin(publicBaseUrl: string | undefined): string | null {
  if (!publicBaseUrl) return null;
  let parsed: URL;
  try {
    parsed = new URL(publicBaseUrl);
  } catch {
    return null;
  }
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== "" && parsed.pathname !== "/")
  ) {
    return null;
  }
  return parsed.origin;
}

/** Exact callback registered on the environment-specific personal GitHub OAuth App. */
export function personalGitHubOAuthCallbackUrl(publicBaseUrl: string | undefined): string | null {
  const origin = canonicalPublicOrigin(publicBaseUrl);
  return origin ? `${origin}/v1/integrations/github-personal/oauth/callback` : null;
}

/**
 * The scopes a Your GitHub connect asks for by default, sorted
 * (`OPENGENI_GITHUB_PERSONAL_OAUTH_SCOPES`, default `repo workflow`). Null
 * when the setting names anything but `repo` and the opt-in scopes, or
 * leaves out `repo`.
 */
export function personalGitHubOAuthScopes(
  settings: Pick<Settings, "githubPersonalOauthScopes">,
): string[] | null {
  const scopes = normalizePersonalGitHubScopes([settings.githubPersonalOauthScopes ?? ""]);
  return personalGitHubTokenScopesAccepted(scopes) ? scopes : null;
}

/**
 * Whether this deployment asks for, and so offers, `workflow`: the setting is
 * the ceiling for the reconnect link and push hint.
 */
export function personalGitHubOffersWorkflowScope(
  settings: Pick<Settings, "githubPersonalOauthScopes">,
): boolean {
  return personalGitHubOAuthScopes(settings)?.includes("workflow") ?? false;
}

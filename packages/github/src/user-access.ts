import type { Settings } from "@opengeni/config";
import { githubAppMissingSettings } from "./app-manifest";
import { GitHubAppApiError, GitHubAppConfigurationError, githubErrorMessage } from "./errors";
import { asInt, githubGet } from "./http";
import { type GitHubAppInstallationSummary, installationSummaryFromPayload } from "./installations";

export async function exchangeGitHubOAuthCodeForUserToken(
  settings: Settings,
  code: string,
): Promise<string> {
  if (!settings.githubClientId || !settings.githubClientSecret) {
    throw new GitHubAppConfigurationError(githubAppMissingSettings(settings));
  }
  const response = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      client_id: settings.githubClientId,
      client_secret: settings.githubClientSecret,
      code,
    }),
  });
  if (!response.ok) {
    throw new GitHubAppApiError(await githubErrorMessage(response));
  }
  const payload = await response.json();
  if (!payload || typeof payload !== "object" || typeof payload.access_token !== "string") {
    throw new GitHubAppApiError("GitHub returned an invalid OAuth token payload");
  }
  return payload.access_token;
}

export async function getAuthenticatedGitHubUser(
  token: string,
): Promise<{ id: number; login: string }> {
  const payload = await githubGet("/user", token);
  const id = payload && typeof payload === "object" ? asInt(payload.id) : null;
  const login =
    payload && typeof payload === "object" && typeof payload.login === "string"
      ? payload.login
      : null;
  if (id === null || !login) {
    throw new GitHubAppApiError("GitHub returned an invalid authenticated user payload");
  }
  return { id, login };
}

export async function listUserAccessibleInstallations(
  token: string,
): Promise<GitHubAppInstallationSummary[]> {
  const out: GitHubAppInstallationSummary[] = [];
  for (let page = 1; ; page += 1) {
    const payload = await githubGet("/user/installations", token, {
      per_page: "100",
      page: String(page),
    });
    const installations: unknown[] | null =
      payload && typeof payload === "object" && Array.isArray(payload.installations)
        ? (payload.installations as unknown[])
        : null;
    if (!installations) {
      throw new GitHubAppApiError("GitHub returned an invalid user installations payload");
    }
    out.push(
      ...installations
        .filter((item): item is Record<string, unknown> =>
          Boolean(item && typeof item === "object" && !Array.isArray(item)),
        )
        .map(installationSummaryFromPayload),
    );
    if (installations.length < 100) {
      return out;
    }
  }
}

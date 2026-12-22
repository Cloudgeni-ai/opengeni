import type { Settings } from "@opengeni/config";
import type { GitHubUserInstallationAccess, GitHubUserRepositoryAccess } from "@opengeni/contracts";
import { githubAppMissingSettings } from "./app-manifest";
import { GitHubAppApiError, GitHubAppConfigurationError, githubErrorMessage } from "./errors";
import { asInt, githubGet } from "./http";
import { type GitHubAppInstallationSummary, installationSummaryFromPayload } from "./installations";
import { repositoryFromPayload, repositoryPermissionsFromPayload } from "./repositories";

/**
 * Exchange a GitHub App user-authorization code and discover the installations
 * and repositories the user can explicitly access. This is compatibility
 * discovery metadata only: visibility and repository permission bits do not
 * prove that the human may install, configure, or bind the App installation.
 * No production binding path may treat this result as authority.
 */
export async function authorizeGitHubAppUser(
  settings: Settings,
  input: { code: string },
): Promise<GitHubUserInstallationAccess[]> {
  const token = await exchangeGitHubOAuthCodeForUserToken(settings, input.code);
  const installations = await listUserAccessibleInstallations(token);
  return await Promise.all(
    installations.map(async (installation) => ({
      ...installation,
      repositories: installation.suspended
        ? []
        : await listUserInstallationRepositories(token, installation),
    })),
  );
}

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

async function listUserInstallationRepositories(
  token: string,
  installation: GitHubAppInstallationSummary,
): Promise<GitHubUserRepositoryAccess[]> {
  const out: GitHubUserRepositoryAccess[] = [];
  const account = {
    ...(installation.accountLogin ? { login: installation.accountLogin } : {}),
    ...(installation.accountType ? { type: installation.accountType } : {}),
  };
  for (let page = 1; ; page += 1) {
    const payload = await githubGet(
      `/user/installations/${installation.installationId}/repositories`,
      token,
      { per_page: "100", page: String(page) },
    );
    if (
      !payload ||
      typeof payload !== "object" ||
      Array.isArray(payload) ||
      !Array.isArray(payload.repositories)
    ) {
      throw new GitHubAppApiError(
        "GitHub returned an invalid user installation repositories payload",
      );
    }
    for (const repository of payload.repositories) {
      if (!repository || typeof repository !== "object" || Array.isArray(repository)) {
        continue;
      }
      const record = repository as Record<string, unknown>;
      out.push({
        ...repositoryFromPayload(record, installation.installationId, account),
        permissions: repositoryPermissionsFromPayload(record.permissions),
      });
    }
    if (payload.repositories.length < 100) {
      return out;
    }
  }
}

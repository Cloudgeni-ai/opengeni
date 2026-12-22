import type { Settings } from "@opengeni/config";
import { createGitHubAppJwt } from "./app-auth";
import { githubAppMissingSettings } from "./app-manifest";
import { GitHubAppApiError, GitHubAppConfigurationError } from "./errors";
import { asInt, githubGet } from "./http";

export type GitHubAppInstallationSummary = {
  installationId: number;
  accountId: number;
  accountLogin: string | null;
  accountType: string | null;
  suspended: boolean;
};

export async function listGitHubAppInstallationSummaries(
  settings: Settings,
): Promise<GitHubAppInstallationSummary[]> {
  const missing = githubAppMissingSettings(settings);
  if (missing.length > 0) {
    throw new GitHubAppConfigurationError(missing);
  }
  const jwt = await createGitHubAppJwt(settings);
  const installations = await listInstallations(jwt);
  return installations.map(installationSummaryFromPayload);
}

export async function getGitHubAppInstallationSummary(
  settings: Settings,
  installationId: number,
): Promise<GitHubAppInstallationSummary | null> {
  const missing = githubAppMissingSettings(settings);
  if (missing.length > 0) {
    throw new GitHubAppConfigurationError(missing);
  }
  const jwt = await createGitHubAppJwt(settings);
  const installation = await getInstallation(jwt, installationId);
  return installation ? installationSummaryFromPayload(installation) : null;
}

export async function listInstallations(token: string): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for (let page = 1; ; page += 1) {
    const payload = await githubGet("/app/installations", token, {
      per_page: "100",
      page: String(page),
    });
    if (!Array.isArray(payload)) {
      throw new GitHubAppApiError("GitHub returned an invalid installations payload");
    }
    out.push(
      ...payload.filter((item): item is Record<string, unknown> =>
        Boolean(item && typeof item === "object" && !Array.isArray(item)),
      ),
    );
    if (payload.length < 100) {
      return out;
    }
  }
}

/** One installation of the App, or null when GitHub does not know it. */
export async function getInstallation(
  jwt: string,
  installationId: number,
): Promise<Record<string, unknown> | null> {
  let payload: unknown;
  try {
    payload = await githubGet(`/app/installations/${installationId}`, jwt);
  } catch (error) {
    if (error instanceof GitHubAppApiError && error.status === 404) return null;
    throw error;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new GitHubAppApiError("GitHub returned an invalid installation payload");
  }
  return payload as Record<string, unknown>;
}

export function installationSummaryFromPayload(
  payload: Record<string, unknown>,
): GitHubAppInstallationSummary {
  const installationId = asInt(payload.id);
  if (installationId === null) {
    throw new GitHubAppApiError("GitHub returned an installation without id");
  }
  const account =
    typeof payload.account === "object" && payload.account
      ? (payload.account as Record<string, unknown>)
      : {};
  const accountId = asInt(account.id);
  if (accountId === null) {
    throw new GitHubAppApiError("GitHub returned an installation without an account id");
  }
  return {
    installationId,
    accountId,
    accountLogin: typeof account.login === "string" ? account.login : null,
    accountType: typeof account.type === "string" ? account.type : null,
    suspended: Boolean(payload.suspended_at),
  };
}

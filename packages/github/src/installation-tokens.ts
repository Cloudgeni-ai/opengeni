import type { Settings } from "@opengeni/config";
import { readResponseTextBounded } from "@opengeni/network";
import { createGitHubAppJwt } from "./app-auth";
import {
  type GitHubAppSigningSettings,
  githubAppMissingSettings,
  githubAppTokenMissingSettings,
} from "./app-manifest";
import { GitHubAppApiError, GitHubAppConfigurationError, githubErrorMessage } from "./errors";
import { githubHeaders } from "./http";
import {
  githubApiBase,
  githubInstallationTokenResponseMaxBytes,
  githubTokenMintTimeoutMs,
} from "./limits";

export async function createGitHubAppInstallationToken(
  settings: Settings,
  input: {
    installationId: number;
    repositoryIds: number[];
  },
): Promise<string> {
  return (await createGitHubAppInstallationTokenWithExpiry(settings, input)).token;
}

export type GitHubAppInstallationToken = {
  token: string;
  expiresAt: string | null;
};

export async function createGitHubAppInstallationTokenWithExpiry(
  settings: Settings,
  input: {
    installationId: number;
    repositoryIds: number[];
  },
): Promise<GitHubAppInstallationToken> {
  const missing = githubAppMissingSettings(settings);
  if (missing.length > 0) {
    throw new GitHubAppConfigurationError(missing);
  }
  return await createGitHubAppInstallationTokenWithSigningSettings(settings, input);
}

/** Mint for a separately registered App without requiring unrelated OAuth settings. */
export async function createGitHubAppInstallationTokenWithSigningSettings(
  settings: GitHubAppSigningSettings,
  input: {
    installationId: number;
    repositoryIds: number[];
    permissions?: Record<string, "read" | "write">;
    timeoutMs?: number;
    /** Stops the mint request (it also has its own timeout). */
    signal?: AbortSignal;
  },
): Promise<GitHubAppInstallationToken> {
  const missing = githubAppTokenMissingSettings(settings);
  if (missing.length > 0) {
    throw new GitHubAppConfigurationError(missing);
  }
  if (!Array.isArray(input.repositoryIds)) {
    throw new GitHubAppApiError(
      "GitHub installation token mint requires an explicit, unique repository allowlist",
    );
  }
  const repositoryIds = [...new Set(input.repositoryIds)];
  if (
    !Number.isSafeInteger(input.installationId) ||
    input.installationId <= 0 ||
    repositoryIds.length === 0 ||
    repositoryIds.length !== input.repositoryIds.length ||
    repositoryIds.some((id) => !Number.isSafeInteger(id) || id <= 0)
  ) {
    throw new GitHubAppApiError(
      "GitHub installation token mint requires an explicit, unique repository allowlist",
    );
  }
  const jwt = await createGitHubAppJwt(settings);
  return await createInstallationToken(jwt, {
    installationId: input.installationId,
    repositoryIds,
    ...(input.permissions ? { permissions: input.permissions } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export function githubAppBotIdentity(settings: Settings): { name: string; email: string } | null {
  const appId = settings.githubAppId?.trim();
  const slug = settings.githubAppSlug?.trim();
  if (!appId || !slug) {
    return null;
  }
  const login = `${slug}[bot]`;
  return {
    name: login,
    email: `${appId}+${login}@users.noreply.github.com`,
  };
}

export const GITHUB_APP_BOT_IDENTITY_UNAVAILABLE_WARNING =
  "github_app_bot_identity_unavailable" as const;

/**
 * Non-secret health posture for the stable sandbox Git identity. API-direct
 * attach and worker-turn startup must add the same identity keys. A complete
 * deployment-level author identity is sufficient because committer values
 * default to it; otherwise a partially configured workspace GitHub App must
 * surface that its bot identity cannot be derived.
 */
export function githubAppBotIdentityWarnings(
  settings: Settings,
): Array<typeof GITHUB_APP_BOT_IDENTITY_UNAVAILABLE_WARNING> {
  const workspaceAppConfigured = [
    settings.githubAppId,
    settings.githubClientId,
    settings.githubClientSecret,
    settings.githubAppSlug,
    settings.githubWebhookSecret,
    settings.githubAppPrivateKey,
  ].some((value) => typeof value === "string" && value.trim().length > 0);
  const explicitGitIdentityConfigured =
    typeof settings.gitAuthorName === "string" &&
    settings.gitAuthorName.trim().length > 0 &&
    typeof settings.gitAuthorEmail === "string" &&
    settings.gitAuthorEmail.trim().length > 0;
  if (
    !workspaceAppConfigured ||
    explicitGitIdentityConfigured ||
    githubAppBotIdentity(settings) !== null
  ) {
    return [];
  }
  return [GITHUB_APP_BOT_IDENTITY_UNAVAILABLE_WARNING];
}

export async function createInstallationToken(
  appJwt: string,
  input: {
    installationId: number;
    repositoryIds?: number[];
    /** Narrow the token below the installation's granted permissions. */
    permissions?: Record<string, "read" | "write">;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<GitHubAppInstallationToken> {
  const body: Record<string, unknown> = {};
  if (input.repositoryIds && input.repositoryIds.length > 0) {
    body.repository_ids = input.repositoryIds;
  }
  if (input.permissions && Object.keys(input.permissions).length > 0) {
    body.permissions = input.permissions;
  }
  const scoped = Object.keys(body).length > 0;
  const response = await fetch(
    `${githubApiBase}/app/installations/${input.installationId}/access_tokens`,
    {
      method: "POST",
      headers: {
        ...githubHeaders(appJwt),
        ...(scoped ? { "Content-Type": "application/json" } : {}),
      },
      redirect: "manual",
      signal: input.signal
        ? AbortSignal.any([
            input.signal,
            AbortSignal.timeout(input.timeoutMs ?? githubTokenMintTimeoutMs),
          ])
        : AbortSignal.timeout(input.timeoutMs ?? githubTokenMintTimeoutMs),
      ...(scoped ? { body: JSON.stringify(body) } : {}),
    },
  );
  if (!response.ok) {
    throw new GitHubAppApiError(await githubErrorMessage(response), response.status);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(
      await readResponseTextBounded(
        response,
        githubInstallationTokenResponseMaxBytes,
        "GitHub installation token response",
      ),
    ) as unknown;
  } catch {
    throw new GitHubAppApiError("GitHub returned an invalid installation token payload");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new GitHubAppApiError("GitHub returned an invalid installation token payload");
  }
  const record = payload as Record<string, unknown>;
  if (typeof record.token !== "string") {
    throw new GitHubAppApiError("GitHub returned an invalid installation token payload");
  }
  return {
    token: record.token,
    expiresAt: typeof record.expires_at === "string" ? record.expires_at : null,
  };
}

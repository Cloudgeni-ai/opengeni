import { SignJWT, importPKCS8 } from "jose";
import { createPrivateKey } from "node:crypto";
import { type GitHubAppSigningSettings, githubAppTokenMissingSettings } from "./app-manifest";
import { GitHubAppConfigurationError } from "./errors";
import { githubHeaders } from "./http";
import { githubApiBase, pkcs8PrivateKeyHeader, rsaPrivateKeyHeader } from "./limits";

export type GitHubAppFetch = (url: string, init: RequestInit) => Promise<Response>;

export async function githubAppRequest(
  settings: GitHubAppSigningSettings,
  path: string,
  init: { method?: "GET" | "PATCH" | "POST"; body?: unknown; timeoutMs?: number },
  fetchImpl: GitHubAppFetch,
): Promise<Response> {
  const jwt = await createGitHubAppJwt(settings);
  return await fetchImpl(`${githubApiBase}${path}`, {
    method: init.method ?? "GET",
    headers: {
      ...(githubHeaders(jwt) as Record<string, string>),
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(init.timeoutMs ?? 10_000),
  });
}

export async function createGitHubAppJwt(settings: GitHubAppSigningSettings): Promise<string> {
  const privateKey = normalizeGitHubAppPrivateKey(settings.githubAppPrivateKey ?? "");
  const appId = settings.githubAppId?.trim();
  if (!appId || !privateKey) {
    throw new GitHubAppConfigurationError(githubAppTokenMissingSettings(settings));
  }
  const key = await importPKCS8(privateKey, "RS256");
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({})
    .setProtectedHeader({ alg: "RS256" })
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 9 * 60)
    .setIssuer(appId)
    .sign(key);
}

export function normalizeGitHubAppPrivateKey(value: string): string {
  const privateKey = value.trim().replace(/\\n/g, "\n");
  if (!privateKey || privateKey.startsWith(pkcs8PrivateKeyHeader)) {
    return privateKey;
  }
  if (privateKey.startsWith(rsaPrivateKeyHeader)) {
    return createPrivateKey(privateKey).export({ type: "pkcs8", format: "pem" }).toString();
  }
  return privateKey;
}

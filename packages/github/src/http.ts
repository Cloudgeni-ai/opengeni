import { readResponseTextBounded } from "@opengeni/network";
import { GitHubAppApiError, githubErrorMessage } from "./errors";
import {
  githubApiBase,
  githubApiVersion,
  githubRepositoryBranchesResponseMaxBytes,
} from "./limits";

export async function githubGet(
  path: string,
  token: string,
  params: Record<string, string> = {},
): Promise<any> {
  const url = new URL(`${githubApiBase}${path}`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  const response = await fetch(url, { headers: githubHeaders(token) });
  if (!response.ok) {
    throw new GitHubAppApiError(await githubErrorMessage(response), response.status);
  }
  return await response.json();
}

export async function githubResponseJsonBounded(
  response: Response,
  label: string,
): Promise<unknown> {
  try {
    return JSON.parse(
      await readResponseTextBounded(response, githubRepositoryBranchesResponseMaxBytes, label),
    ) as unknown;
  } catch {
    throw new GitHubAppApiError(`${label} was invalid or too large`);
  }
}

export function githubHeaders(token?: string): HeadersInit {
  return {
    Accept: "application/vnd.github+json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    "X-GitHub-Api-Version": githubApiVersion,
  };
}

export function asInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return Number(value);
  }
  return null;
}

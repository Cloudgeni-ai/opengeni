import type { Settings } from "@opengeni/config";
import type { GitHubAppRepositoryBranchPage } from "@opengeni/contracts";
import { GitHubAppApiError, githubErrorMessage } from "./errors";
import { asInt, githubHeaders, githubResponseJsonBounded } from "./http";
import { createGitHubAppInstallationTokenWithSigningSettings } from "./installation-tokens";
import { githubApiBase, githubRepositoryBranchesTimeoutMs } from "./limits";

/**
 * List one bounded page of branch suggestions with an exact repository-scoped
 * installation token. The token remains local to this server-side helper and
 * is never returned in repository or branch metadata.
 */
export async function listGitHubAppRepositoryBranches(
  settings: Settings,
  input: {
    installationId: number;
    repositoryId: number;
    page: number;
    limit: number;
  },
): Promise<GitHubAppRepositoryBranchPage> {
  if (
    !Number.isSafeInteger(input.installationId) ||
    input.installationId <= 0 ||
    !Number.isSafeInteger(input.repositoryId) ||
    input.repositoryId <= 0 ||
    !Number.isSafeInteger(input.page) ||
    input.page <= 0 ||
    input.page > 10_000 ||
    !Number.isSafeInteger(input.limit) ||
    input.limit <= 0 ||
    input.limit > 100
  ) {
    throw new GitHubAppApiError("GitHub branch lookup requires bounded exact repository input");
  }
  const minted = await createGitHubAppInstallationTokenWithSigningSettings(settings, {
    installationId: input.installationId,
    repositoryIds: [input.repositoryId],
    permissions: { contents: "read", metadata: "read" },
    timeoutMs: githubRepositoryBranchesTimeoutMs,
  });
  const repositoryResponse = await githubRepositoryBranchesFetch(
    new URL(`${githubApiBase}/repositories/${input.repositoryId}`),
    minted.token,
    "GitHub repository branch identity",
  );
  const repositoryPayload = await githubResponseJsonBounded(
    repositoryResponse,
    "GitHub repository branch identity response",
  );
  if (
    !repositoryPayload ||
    typeof repositoryPayload !== "object" ||
    Array.isArray(repositoryPayload)
  ) {
    throw new GitHubAppApiError("GitHub returned an invalid repository branch identity payload");
  }
  const repository = repositoryPayload as Record<string, unknown>;
  const repositoryId = asInt(repository.id);
  const fullName = typeof repository.full_name === "string" ? repository.full_name : "";
  const defaultBranch =
    typeof repository.default_branch === "string" ? repository.default_branch : "";
  const coordinates = fullName.split("/");
  if (
    repositoryId !== input.repositoryId ||
    coordinates.length !== 2 ||
    !coordinates[0] ||
    !coordinates[1] ||
    defaultBranch.length === 0 ||
    defaultBranch.length > 1024
  ) {
    throw new GitHubAppApiError("GitHub returned an invalid repository branch identity payload");
  }
  const branchUrl = new URL(
    `${githubApiBase}/repos/${encodeURIComponent(coordinates[0])}/${encodeURIComponent(coordinates[1])}/branches`,
  );
  branchUrl.searchParams.set("page", String(input.page));
  branchUrl.searchParams.set("per_page", String(input.limit));
  const branchesResponse = await githubRepositoryBranchesFetch(
    branchUrl,
    minted.token,
    "GitHub repository branches",
  );
  const branchPayload = await githubResponseJsonBounded(
    branchesResponse,
    "GitHub repository branches response",
  );
  if (!Array.isArray(branchPayload) || branchPayload.length > input.limit) {
    throw new GitHubAppApiError("GitHub returned an invalid repository branches payload");
  }
  const branches: string[] = [];
  const seen = new Set<string>();
  for (const value of branchPayload) {
    const name =
      value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>).name
        : null;
    if (typeof name !== "string" || name.length === 0 || name.length > 1024 || seen.has(name)) {
      throw new GitHubAppApiError("GitHub returned an invalid repository branches payload");
    }
    seen.add(name);
    branches.push(name);
  }
  return {
    installationId: input.installationId,
    repositoryId: input.repositoryId,
    defaultBranch,
    branches,
    nextPage: branchPayload.length === input.limit && input.page < 10_000 ? input.page + 1 : null,
  };
}

/** At most this many candidate branch names are checked per lookup. */
const GITHUB_BRANCH_CANDIDATE_LIMIT = 10;

/** Whether git accepts `name` as a branch name (the rules of `git check-ref-format --branch`). */
export function isGitBranchName(name: string): boolean {
  if (name.length === 0 || name === "@" || name.startsWith("-")) return false;
  if (name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  if (name.includes("..") || name.includes("//") || name.includes("@{")) return false;
  if (/[\u0000-\u0020\u007f~^:?*[\\]/u.test(name)) return false;
  return name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
}

/**
 * The longest of `candidates` that is a branch of one exact repository, or
 * null when none is. Each candidate is checked by name (no listing), so a
 * branch on any page is found. Uses one read-only installation token scoped
 * to `repositoryId`, which never leaves this helper.
 */
export async function findGitHubAppRepositoryBranch(
  settings: Settings,
  input: {
    installationId: number;
    repositoryId: number;
    candidates: readonly string[];
    /** Stops the lookup's GitHub requests (each also has its own timeout). */
    signal?: AbortSignal | undefined;
  },
): Promise<string | null> {
  const requested = [...new Set(input.candidates)];
  if (
    !Number.isSafeInteger(input.installationId) ||
    input.installationId <= 0 ||
    !Number.isSafeInteger(input.repositoryId) ||
    input.repositoryId <= 0 ||
    requested.length === 0 ||
    requested.length > GITHUB_BRANCH_CANDIDATE_LIMIT ||
    requested.some((name) => name.length > 1024)
  ) {
    throw new GitHubAppApiError("GitHub branch lookup requires bounded exact repository input");
  }
  // Only names git accepts as a branch reach a request URL: a `.` or `..`
  // part would resolve to another GitHub API path that receives the token.
  // An empty name or one with a control character is skipped the same way,
  // so one bad candidate never stops the others.
  const candidates = requested.filter(isGitBranchName);
  if (candidates.length === 0) return null;
  if (input.signal?.aborted) throw new GitHubAppApiError("GitHub branch lookup was stopped");
  const minted = await createGitHubAppInstallationTokenWithSigningSettings(settings, {
    installationId: input.installationId,
    repositoryIds: [input.repositoryId],
    permissions: { contents: "read", metadata: "read" },
    timeoutMs: githubRepositoryBranchesTimeoutMs,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const identity = await githubResponseJsonBounded(
    await githubRepositoryBranchesFetch(
      new URL(`${githubApiBase}/repositories/${input.repositoryId}`),
      minted.token,
      "GitHub repository branch identity",
      input.signal,
    ),
    "GitHub repository branch identity response",
  );
  const record =
    identity && typeof identity === "object" && !Array.isArray(identity)
      ? (identity as Record<string, unknown>)
      : {};
  const coordinates = typeof record.full_name === "string" ? record.full_name.split("/") : [];
  if (
    asInt(record.id) !== input.repositoryId ||
    coordinates.length !== 2 ||
    !coordinates[0] ||
    !coordinates[1]
  ) {
    throw new GitHubAppApiError("GitHub returned an invalid repository branch identity payload");
  }
  const base = `${githubApiBase}/repos/${encodeURIComponent(coordinates[0])}/${encodeURIComponent(coordinates[1])}/branches`;
  const found = await Promise.all(
    candidates.map(async (name) => {
      const path = name.split("/").map(encodeURIComponent).join("/");
      let response: Response;
      try {
        response = await fetch(new URL(`${base}/${path}`), {
          headers: githubHeaders(minted.token),
          redirect: "manual",
          signal: githubRepositoryBranchesSignal(input.signal),
        });
      } catch {
        throw new GitHubAppApiError("GitHub repository branch request failed");
      }
      if (response.status === 404) {
        await response.body?.cancel();
        return false;
      }
      if (!response.ok) {
        throw new GitHubAppApiError(await githubErrorMessage(response), response.status);
      }
      const payload = await githubResponseJsonBounded(
        response,
        "GitHub repository branch response",
      );
      return (
        payload !== null &&
        typeof payload === "object" &&
        (payload as Record<string, unknown>).name === name
      );
    }),
  );
  let longest: string | null = null;
  candidates.forEach((name, index) => {
    if (found[index] && (longest === null || name.length > longest.length)) longest = name;
  });
  return longest;
}

async function githubRepositoryBranchesFetch(
  url: URL,
  token: string,
  label: string,
  signal?: AbortSignal,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: githubHeaders(token),
      redirect: "manual",
      signal: githubRepositoryBranchesSignal(signal),
    });
  } catch {
    throw new GitHubAppApiError(`${label} request failed`);
  }
  if (!response.ok) {
    throw new GitHubAppApiError(await githubErrorMessage(response), response.status);
  }
  return response;
}

/** The branch requests' own timeout, ended early by the caller's signal. */
function githubRepositoryBranchesSignal(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(githubRepositoryBranchesTimeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

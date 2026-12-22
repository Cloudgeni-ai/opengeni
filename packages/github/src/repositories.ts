import type { Settings } from "@opengeni/config";
import type { GitHubRepository, GitHubRepositoryPermissions } from "@opengeni/contracts";
import { createGitHubAppJwt } from "./app-auth";
import {
  type GitHubAppSigningSettings,
  githubAppMissingSettings,
  githubAppTokenMissingSettings,
} from "./app-manifest";
import { GitHubAppApiError, GitHubAppConfigurationError, githubErrorMessage } from "./errors";
import { asInt, githubGet, githubHeaders } from "./http";
import { type GitHubAppInstallationToken, createInstallationToken } from "./installation-tokens";
import { getInstallation, listInstallations } from "./installations";
import { githubApiBase, githubRepositoryLookupTimeoutMs } from "./limits";

export async function listGitHubAppRepositories(
  settings: Settings,
  input: {
    installationIds?: number[];
  } = {},
): Promise<GitHubRepository[]> {
  const missing = githubAppMissingSettings(settings);
  if (missing.length > 0) {
    throw new GitHubAppConfigurationError(missing);
  }
  return await listGitHubAppRepositoriesWithSigningSettings(settings, input);
}

/** List repositories for a separately registered App that needs only signing credentials. */
export async function listGitHubAppRepositoriesWithSigningSettings(
  settings: GitHubAppSigningSettings,
  input: {
    installationIds?: number[];
  } = {},
): Promise<GitHubRepository[]> {
  const missing = githubAppTokenMissingSettings(settings);
  if (missing.length > 0) {
    throw new GitHubAppConfigurationError(missing);
  }
  const allowedInstallations = input.installationIds ? new Set(input.installationIds) : null;
  if (allowedInstallations && allowedInstallations.size === 0) {
    return [];
  }
  const jwt = await createGitHubAppJwt(settings);
  // One cap on GitHub requests in flight for the whole listing, shared by
  // every installation (the no-IDs path lists all of the App's installations).
  // Only leaf requests take a slot, so tasks waiting on each other never hold one.
  const limit = createRequestLimiter(GITHUB_LISTING_REQUEST_CONCURRENCY);
  // Named installations are read one by one rather than paging through every
  // installation of the App.
  const installations = allowedInstallations
    ? (
        await Promise.all(
          [...allowedInstallations].map(async (installationId) =>
            Number.isSafeInteger(installationId) && installationId > 0
              ? await limit(() => getInstallation(jwt, installationId))
              : null,
          ),
        )
      ).filter((installation): installation is Record<string, unknown> => installation !== null)
    : await listInstallations(jwt);
  // Installations are independent, so they are listed concurrently; the
  // result is sorted, so it does not depend on which answers first.
  const lists = await Promise.all(
    installations.map(async (installation): Promise<GitHubRepository[]> => {
      if (installation.suspended_at) {
        return [];
      }
      const installationId = asInt(installation.id);
      if (installationId === null) {
        return [];
      }
      if (allowedInstallations && !allowedInstallations.has(installationId)) {
        return [];
      }
      const account =
        typeof installation.account === "object" && installation.account
          ? (installation.account as Record<string, unknown>)
          : {};
      const token = await limit(() => createInstallationToken(jwt, { installationId }));
      return await listInstallationRepositories(token.token, installationId, account, limit);
    }),
  );
  const repositories = lists.flat();
  repositories.sort((left, right) => left.fullName.localeCompare(right.fullName));
  return repositories;
}

export type GitHubAppInstallationRepositoryLookupInput = {
  installationId: number;
  owner: string;
  name: string;
};

export type GitHubAppInstallationRepositoryLookup = (
  input: GitHubAppInstallationRepositoryLookupInput,
) => Promise<GitHubRepository | null>;

/**
 * Resolve one `owner/name` repository through an exact App installation and
 * return GitHub's stable repository identity, or null when that installation
 * cannot see the repository. The server-side lookup token never leaves the
 * caller and grants nothing by itself: the workspace allowlist decides whether
 * the returned id may mint a sandbox-bound token.
 */
export async function getGitHubAppInstallationRepository(
  settings: Settings,
  input: GitHubAppInstallationRepositoryLookupInput,
): Promise<GitHubRepository | null> {
  return await createGitHubAppInstallationRepositoryLookup(settings)(input);
}

/**
 * One lookup client that reuses a server-side installation token per
 * installation for its lifetime (one worker turn), so several bare repository
 * URIs from the same installation cost one mint plus one read each.
 */
export function createGitHubAppInstallationRepositoryLookup(
  settings: Settings,
): GitHubAppInstallationRepositoryLookup {
  const missing = githubAppMissingSettings(settings);
  if (missing.length > 0) {
    throw new GitHubAppConfigurationError(missing);
  }
  const tokens = new Map<number, Promise<GitHubAppInstallationToken>>();
  const installationToken = (installationId: number): Promise<GitHubAppInstallationToken> => {
    let pending = tokens.get(installationId);
    if (!pending) {
      // Metadata-read only: the lookup needs the repository id, never contents.
      // Bounded well below the sandbox mint timeout so a slow GitHub cannot
      // hold turn start; the caller proceeds bare on expiry.
      pending = createGitHubAppJwt(settings).then((jwt) =>
        createInstallationToken(jwt, {
          installationId,
          permissions: { metadata: "read" },
          timeoutMs: githubRepositoryLookupTimeoutMs,
        }),
      );
      pending.catch(() => tokens.delete(installationId));
      tokens.set(installationId, pending);
    }
    return pending;
  };
  return async (input) => {
    const owner = input.owner.trim();
    const name = input.name.trim();
    if (
      !/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/u.test(owner) ||
      !/^[A-Za-z0-9._-]+$/u.test(name)
    ) {
      return null;
    }
    const token = await installationToken(input.installationId);
    const response = await fetch(
      `${githubApiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
      {
        headers: githubHeaders(token.token),
        signal: AbortSignal.timeout(githubRepositoryLookupTimeoutMs),
      },
    );
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new GitHubAppApiError(await githubErrorMessage(response), response.status);
    }
    const payload = await response.json();
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new GitHubAppApiError("GitHub returned an invalid repository payload");
    }
    const record = payload as Record<string, unknown>;
    const account =
      record.owner && typeof record.owner === "object" && !Array.isArray(record.owner)
        ? (record.owner as Record<string, unknown>)
        : {};
    return repositoryFromPayload(record, input.installationId, account);
  };
}

/**
 * The repositories among `repositoryIds` that this App installation can no
 * longer mint a token for, because the repository was deleted, removed from
 * the installation, or the installation itself is gone. It asks exactly the
 * question the sandbox token mint asks: one metadata-read token scoped to the
 * whole list, and only when GitHub refuses that, one probe per repository to
 * find which. The probe tokens never leave this function and grant nothing.
 * Any other failure (timeout, 5xx, rate limit) throws, because it proves
 * nothing about a single repository.
 */
export async function findInaccessibleGitHubAppInstallationRepositories(
  settings: Settings,
  input: { installationId: number; repositoryIds: number[]; signal?: AbortSignal },
): Promise<number[]> {
  input.signal?.throwIfAborted();
  const missing = githubAppMissingSettings(settings);
  if (missing.length > 0) {
    throw new GitHubAppConfigurationError(missing);
  }
  const repositoryIds = [...new Set(input.repositoryIds)];
  if (
    !Number.isSafeInteger(input.installationId) ||
    input.installationId <= 0 ||
    repositoryIds.some((id) => !Number.isSafeInteger(id) || id <= 0)
  ) {
    throw new GitHubAppApiError("GitHub repository access check requires positive integer ids");
  }
  if (repositoryIds.length === 0) return [];
  const jwt = await createGitHubAppJwt(settings);
  const probe = async (ids: number[]): Promise<"accessible" | "inaccessible" | "gone"> => {
    input.signal?.throwIfAborted();
    try {
      await createInstallationToken(jwt, {
        installationId: input.installationId,
        repositoryIds: ids,
        permissions: { metadata: "read" },
        timeoutMs: githubRepositoryLookupTimeoutMs,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      return "accessible";
    } catch (error) {
      input.signal?.throwIfAborted();
      if (error instanceof GitHubAppApiError) {
        // 422: at least one repository does not exist or is not accessible to
        // the installation. 404: the installation itself no longer exists.
        if (error.status === 422) return "inaccessible";
        if (error.status === 404) return "gone";
      }
      throw error;
    }
  };
  const all = await probe(repositoryIds);
  if (all === "accessible") return [];
  if (all === "gone" || repositoryIds.length === 1) return repositoryIds;
  // Healthy installations still take exactly one batch probe. A 422 is the
  // expensive exceptional path: admit individual probes lazily, stop admitting
  // after cancellation/outage, and join every request already sent.
  const outcomes: Array<{ id: number; outcome: "accessible" | "inaccessible" | "gone" }> = [];
  let next = 0;
  let failed = false;
  const settled = await Promise.allSettled(
    Array.from({ length: Math.min(8, repositoryIds.length) }, async () => {
      while (!failed && next < repositoryIds.length) {
        const index = next++;
        const id = repositoryIds[index]!;
        try {
          outcomes[index] = { id, outcome: await probe([id]) };
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }),
  );
  const failure = settled.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failure) throw failure.reason;
  input.signal?.throwIfAborted();
  if (outcomes.some(({ outcome }) => outcome === "gone")) return repositoryIds;
  return outcomes.flatMap(({ id, outcome }) => (outcome === "accessible" ? [] : [id]));
}

export async function listInstallationRepositories(
  token: string,
  installationId: number,
  account: Record<string, unknown>,
  limit: RequestLimiter = (request) => request(),
): Promise<GitHubRepository[]> {
  const readPage = async (page: number) => {
    const payload = await limit(() =>
      githubGet("/installation/repositories", token, {
        per_page: String(INSTALLATION_REPOSITORY_PAGE_SIZE),
        page: String(page),
      }),
    );
    if (
      !payload ||
      typeof payload !== "object" ||
      Array.isArray(payload) ||
      !Array.isArray(payload.repositories)
    ) {
      throw new GitHubAppApiError("GitHub returned an invalid repositories payload");
    }
    const repositories: GitHubRepository[] = [];
    for (const repo of payload.repositories) {
      if (repo && typeof repo === "object" && !Array.isArray(repo)) {
        repositories.push(
          repositoryFromPayload(repo as Record<string, unknown>, installationId, account),
        );
      }
    }
    const totalCount = asInt(payload.total_count);
    return {
      repositories,
      full: payload.repositories.length >= INSTALLATION_REPOSITORY_PAGE_SIZE,
      totalCount,
    };
  };
  const first = await readPage(1);
  const out = [...first.repositories];
  if (!first.full) return out;
  // The first page says how many pages there are: read the rest concurrently
  // (a few at a time) instead of one round trip after another. The same pages
  // are read either way; if the count grew meanwhile, keep paging after them.
  const knownPages =
    first.totalCount !== null ? Math.ceil(first.totalCount / INSTALLATION_REPOSITORY_PAGE_SIZE) : 1;
  let page = 2;
  let lastFull = true;
  while (page <= knownPages && lastFull) {
    const batch = Array.from(
      { length: Math.min(INSTALLATION_REPOSITORY_PAGE_CONCURRENCY, knownPages - page + 1) },
      (_, index) => page + index,
    );
    const results = await Promise.all(batch.map(readPage));
    for (const result of results) {
      out.push(...result.repositories);
      lastFull = result.full;
      if (!lastFull) break;
    }
    page += batch.length;
  }
  while (lastFull) {
    const result = await readPage(page);
    out.push(...result.repositories);
    lastFull = result.full;
    page += 1;
  }
  return out;
}

const INSTALLATION_REPOSITORY_PAGE_SIZE = 100;

const INSTALLATION_REPOSITORY_PAGE_CONCURRENCY = 8;

const GITHUB_LISTING_REQUEST_CONCURRENCY = 8;

type RequestLimiter = <T>(request: () => Promise<T>) => Promise<T>;

/** At most `max` requests run at once; the rest start in arrival order. */
function createRequestLimiter(max: number): RequestLimiter {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(request: () => Promise<T>): Promise<T> => {
    if (active >= max) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      active += 1;
    }
    try {
      return await request();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

export function repositoryFromPayload(
  payload: Record<string, unknown>,
  installationId: number,
  account: Record<string, unknown>,
): GitHubRepository {
  const id = asInt(payload.id);
  const fullName = String(payload.full_name ?? "");
  if (id === null || !fullName) {
    throw new GitHubAppApiError("GitHub returned a repository without id/full_name");
  }
  return {
    id,
    installationId,
    fullName,
    name: String(payload.name ?? fullName.split("/").at(-1) ?? fullName),
    private: Boolean(payload.private),
    htmlUrl: String(payload.html_url ?? `https://github.com/${fullName}`),
    cloneUrl: String(payload.clone_url ?? `https://github.com/${fullName}.git`),
    defaultBranch: String(payload.default_branch ?? "main"),
    accountLogin: String(account.login ?? fullName.split("/", 1)[0]),
    accountType: typeof account.type === "string" ? account.type : null,
    ...(typeof payload.archived === "boolean" ? { archived: payload.archived } : {}),
    ...(typeof payload.size === "number" && Number.isInteger(payload.size) && payload.size >= 0
      ? { sizeKb: payload.size }
      : {}),
  };
}

export function repositoryPermissionsFromPayload(payload: unknown): GitHubRepositoryPermissions {
  const permissions =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  return {
    admin: permissions.admin === true,
    maintain: permissions.maintain === true,
    push: permissions.push === true,
    triage: permissions.triage === true,
    pull: permissions.pull === true,
  };
}

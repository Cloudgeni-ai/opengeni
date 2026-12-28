import { GITHUB_REST_TOOL_NAMES } from "@opengeni/contracts";
import type { FetchLike } from "@opengeni/network";
import { GITHUB_REST_API_ORIGIN } from "./constants";
import { GitHubRestAuthorityError } from "./errors";

export type GitHubRestAuthorityKind = "workspace_app" | "personal_oauth";

export type GitHubRestRepository = Readonly<{
  repositoryId: string;
  fullName: string;
  canonicalUrl: string;
  defaultRef: string;
  access: "read" | "write";
  authorityKind: GitHubRestAuthorityKind;
  /** Private policy identity. It never enters schemas or tool results. */
  connectionId: string;
}>;

export type GitHubRestResolvedAuthority = Readonly<{
  headers: Readonly<Record<string, string>>;
  connectionId: string;
  actor: Readonly<{
    kind: GitHubRestAuthorityKind;
    login: string;
  }>;
  authorizeProviderRequest?: () => Promise<boolean>;
}>;

export type GitHubRestMcpServerOptions = {
  serverId: string;
  authorityKind: GitHubRestAuthorityKind;
  /** The repositories accepted for the task. May be empty with `resolveRepository`. */
  repositories: readonly GitHubRestRepository[];
  /**
   * All my repositories: a repository outside `repositories`, by `owner/name`,
   * as the actor may use it now (checked with GitHub), or null when it may
   * not be used. Without it only `repositories` can be used.
   */
  resolveRepository?: (fullName: string) => Promise<GitHubRestRepository | null>;
  /**
   * Account-level reads that name no single repository (the person's
   * organizations and an owner's repositories). Without it those tools are
   * not offered.
   */
  account?: {
    connectionId: string;
    resolveAuthority: (input: {
      serverId: string;
      toolName: string;
      destinationUrl: string;
      forceRefresh: boolean;
    }) => Promise<GitHubRestResolvedAuthority>;
  };
  resolveAuthority: (input: {
    serverId: string;
    toolName: string;
    destinationUrl: string;
    repository: GitHubRestRepository;
    write: boolean;
    forceRefresh: boolean;
  }) => Promise<GitHubRestResolvedAuthority>;
  fetchImpl?: FetchLike;
};

/** How long one internal GitHub tools request may take (worker and API alike). */
export const GITHUB_REST_INTERNAL_TIMEOUT_MS = 20_000;

/** The tools-server configuration of an internal GitHub tools server (no remote MCP is contacted). */
export function githubRestInternalServerConfig(id: string, name: string) {
  return {
    id,
    name,
    url: `${GITHUB_REST_API_ORIGIN}/`,
    allowedTools: [...GITHUB_REST_TOOL_NAMES],
    timeoutMs: GITHUB_REST_INTERNAL_TIMEOUT_MS,
    cacheToolsList: true,
  };
}

/** Only a well-formed bearer authorization from a resolved credential. */
export function githubRestBearerHeaders(headers: Record<string, string>): Record<string, string> {
  const authorization = new Headers(headers).get("authorization");
  if (
    !authorization ||
    !/^Bearer [^\u0000-\u0020\u007f]+$/u.test(authorization) ||
    authorization.length > 16_384
  ) {
    throw new GitHubRestAuthorityError("Personal GitHub authorization header is unavailable");
  }
  return { authorization };
}

/** A GET to api.github.com only, for authority lookups (a repository's live access). */
export function githubRestGetter(
  headers: Record<string, string>,
  fetchImpl?: typeof fetch,
): (url: URL) => Promise<Response> {
  return async (url: URL): Promise<Response> => {
    if (url.origin !== GITHUB_REST_API_ORIGIN) {
      throw new GitHubRestAuthorityError("GitHub REST destination binding mismatch");
    }
    return await (fetchImpl ?? fetch)(url, {
      method: "GET",
      // A renamed repository answers with a same-origin redirect; the shared
      // lookup follows it only to api.github.com.
      redirect: "manual",
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "OpenGeni-GitHub-Bridge/1",
        ...headers,
      },
      signal: AbortSignal.timeout(GITHUB_REST_INTERNAL_TIMEOUT_MS),
    });
  };
}

/** The live-repository cache key of one personal GitHub connection grant. */
export function personalGitHubRestCacheScope(
  connectionId: string,
  current: { connectionAuthorityGeneration: number; credentialBindingId: string },
): string {
  return `${connectionId}|${current.connectionAuthorityGeneration}|${current.credentialBindingId}`;
}

export function assertRepository(
  repository: GitHubRestRepository,
  authorityKind: GitHubRestAuthorityKind,
) {
  if (
    repository.authorityKind !== authorityKind ||
    !/^[1-9]\d*$/u.test(repository.repositoryId) ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository.fullName) ||
    repository.canonicalUrl !== `https://github.com/${repository.fullName}` ||
    !repository.defaultRef ||
    !repository.connectionId
  ) {
    throw new Error("GitHub REST bridge repository authority is invalid");
  }
}

export function assertGitHubDestination(url: URL) {
  if (
    url.protocol !== "https:" ||
    url.origin !== GITHUB_REST_API_ORIGIN ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new GitHubRestAuthorityError("GitHub REST destination binding mismatch");
  }
}

export function assertResolvedAuthority(
  repository: Pick<GitHubRestRepository, "connectionId" | "authorityKind">,
  authority: GitHubRestResolvedAuthority,
): void {
  if (authority.connectionId !== repository.connectionId) {
    throw new GitHubRestAuthorityError("GitHub authority identity changed");
  }
  if (authority.actor.kind !== repository.authorityKind) {
    throw new GitHubRestAuthorityError("GitHub actor authority changed");
  }
}

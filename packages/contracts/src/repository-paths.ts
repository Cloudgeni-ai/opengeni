// Repository URI normalization and portable resource mount paths. Lives outside the
// root module so clients that need only these helpers (for example the native app)
// do not evaluate every contract schema. The root re-exports everything here.
import type { GitCredentialProvider } from "./connections/git-credentials";

type GitRemotePathSemantics = "dot_git_alias" | "exact";

/**
 * Provider-declared remote-path behavior. Keeping this exhaustive makes a new
 * provider choose its semantics instead of inheriting GitHub conventions.
 */
const GIT_REMOTE_PATH_SEMANTICS = {
  github: "dot_git_alias",
  gitlab: "dot_git_alias",
  azure_devops: "exact",
} as const satisfies Record<GitCredentialProvider, GitRemotePathSemantics>;

function gitRemotePathSemantics(
  provider: GitCredentialProvider | null | undefined,
): GitRemotePathSemantics {
  return provider ? GIT_REMOTE_PATH_SEMANTICS[provider] : "exact";
}

export class RepositoryUriError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepositoryUriError";
  }
}

/**
 * Normalize only the safe, provider-neutral parts of an HTTPS clone URI.
 *
 * The provider-defined path is opaque: this helper never adds or removes a
 * `.git` suffix. Embedded user info, query parameters, and fragments are not
 * durable resource identity and are omitted, matching the existing secret-free
 * resource contract.
 */
export function normalizeRepositoryTransportUri(uri: string): string {
  let url: URL;
  try {
    url = new URL(uri.trim());
  } catch {
    throw new RepositoryUriError(`invalid repository URI: ${uri}`);
  }
  if (url.protocol !== "https:" || !url.hostname) {
    throw new RepositoryUriError("repository resources must use HTTPS Git URLs");
  }
  const path = url.pathname.replace(/^\/+|\/+$/g, "");
  if (path.split("/").filter(Boolean).length < 2) {
    throw new RepositoryUriError("repository URL must include owner and repo");
  }
  return `https://${url.host.toLowerCase()}/${path}`;
}

/**
 * Return every URI spelling that a provider explicitly declares equivalent.
 * Exact-path and unqualified providers return only the normalized input URI.
 */
export function gitRemoteUriAliases(
  uri: string,
  provider: GitCredentialProvider | null | undefined,
): string[] {
  const normalizedUri = normalizeRepositoryTransportUri(uri);
  if (gitRemotePathSemantics(provider) === "exact") {
    return [normalizedUri];
  }
  const base = normalizedUri.replace(/\.git$/, "");
  return [...new Set([normalizedUri, base, `${base}.git`])];
}

/** Stable remote identity for deduplication and credential-binding ownership. */
export function gitRemoteIdentity(
  uri: string,
  provider: GitCredentialProvider | null | undefined,
): string {
  const normalizedUri = normalizeRepositoryTransportUri(uri);
  return gitRemotePathSemantics(provider) === "dot_git_alias"
    ? normalizedUri.replace(/\.git$/, "")
    : normalizedUri;
}

/**
 * Comparison key for "the same repository" across stored session resources,
 * provider-bound turn resources and provider repository identities. It
 * ignores letter case and a trailing `.git`, so a bare stored URI and its
 * bound form compare equal. An unparsable URI has no key.
 */
export function repositoryMembershipKey(uri: string): string | null {
  try {
    return normalizeRepositoryTransportUri(uri)
      .replace(/\.git$/i, "")
      .toLowerCase();
  } catch {
    return null;
  }
}

export class ResourceMountPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResourceMountPathError";
  }
}

/**
 * Normalize one workspace-relative resource mount path for every runtime.
 *
 * Backslashes are treated as separators so a path cannot be harmless on Linux
 * but become traversal on a connected Windows machine. Empty, absolute,
 * drive-qualified, dot-segment, NUL-containing, and repeated-separator paths
 * fail closed instead of being silently reinterpreted.
 */
export function normalizeResourceMountPath(path: string): string {
  const normalizedSeparators = path.trim().replace(/\\/g, "/");
  if (
    !normalizedSeparators ||
    normalizedSeparators.startsWith("/") ||
    /^[A-Za-z]:\//.test(normalizedSeparators) ||
    normalizedSeparators.includes("\0")
  ) {
    throw new ResourceMountPathError(`invalid resource mount path: ${path}`);
  }
  const segments = normalizedSeparators.split("/");
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        /[<>:"|?*\u0000-\u001f]/.test(segment) ||
        /[ .]$/.test(segment) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment),
    )
  ) {
    throw new ResourceMountPathError(`invalid resource mount path: ${path}`);
  }
  return segments.join("/");
}

/** Normalize a repository-internal subpath while preserving legacy `/path/` input. */
export function normalizeRepositorySubpath(path: string): string {
  const relative = path
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  return normalizeResourceMountPath(relative);
}

/** A conservative collision identity that is portable to case-insensitive hosts. */
export function resourceMountPathCollisionKey(path: string): string {
  return normalizeResourceMountPath(path).normalize("NFKC").toLowerCase();
}

/**
 * Default repository mount identity. The normalized remote host (including a
 * non-default port) is part of the path, so equal owner/repo names on GitHub,
 * GitLab, Azure DevOps, or a custom host do not collide. Encoding the host keeps
 * IPv6/custom-port identities inside one portable path segment.
 */
export function defaultRepositoryMountPath(
  uri: string,
  provider?: GitCredentialProvider | null,
): string {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new ResourceMountPathError(`invalid repository URI for mount path: ${uri}`);
  }
  if (url.protocol !== "https:" || !url.host) {
    throw new ResourceMountPathError(`invalid repository URI for mount path: ${uri}`);
  }
  const remotePath = url.pathname.replace(/^\/+|\/+$/g, "");
  const repositoryPath =
    gitRemotePathSemantics(provider) === "dot_git_alias"
      ? remotePath.replace(/\.git$/, "")
      : remotePath;
  const segments = repositoryPath.split("/").filter(Boolean);
  if (segments.length < 2) {
    throw new ResourceMountPathError(`repository URI must include owner and repo: ${uri}`);
  }
  return normalizeResourceMountPath(
    `repos/${encodeURIComponent(url.host.toLowerCase())}/${segments.join("/")}`,
  );
}

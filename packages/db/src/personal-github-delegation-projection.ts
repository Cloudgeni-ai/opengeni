import { ResourceRef, type McpPersonalConnectionDelegation } from "@opengeni/contracts";

type RepositorySnapshot = NonNullable<
  McpPersonalConnectionDelegation["personalGitHubRepositorySelection"]
>["repositories"][number];
type RepositoryResource = Extract<ResourceRef, { kind: "repository" }>;

/**
 * Another session's Your GitHub authority, fitted to the repositories of the
 * session it now runs in.
 *
 * An agent message or steer carries its sender's accepted delegations, whose
 * repository list names the sender's repositories. The receiving turn checks
 * that list against its own repositories exactly, so a sender with other
 * repositories (or none) made every such turn fail at start. The list is
 * rebuilt for the receiver's repositories, never beyond what the sender held:
 * a repository the sender held at that access, or any repository its All my
 * repositories covers. With `partialAccess` the others are left out, so only
 * Git for them stops in the turn; without it (or when none is left) the turn
 * runs without Your GitHub.
 */
export function projectPersonalGitHubDelegationsOntoResources(
  delegations: McpPersonalConnectionDelegation[],
  /** The session's stored resources; an unreadable entry grants nothing. */
  resources: readonly unknown[],
  partialAccess: boolean,
): McpPersonalConnectionDelegation[] {
  const { requested, unreadable } = personalGitHubResources(resources);
  return delegations.flatMap((delegation) => {
    const snapshot = delegation.personalGitHubRepositorySelection;
    if (delegation.connectionType !== "github_personal" || !snapshot) return [delegation];
    if (unreadable) return [];
    const all = snapshot.allRepositoriesAccess;
    const repositories: RepositorySnapshot[] = [];
    for (const resource of requested) {
      const access = resource.access;
      const ref = resource.ref;
      if (
        resource.credentialBindingId !== snapshot.credentialBindingId ||
        typeof resource.repositoryId !== "string" ||
        (access !== "read" && access !== "write") ||
        typeof ref !== "string" ||
        ref.length === 0
      ) {
        continue;
      }
      const held = snapshot.repositories.find(
        (candidate) =>
          candidate.repositoryId === resource.repositoryId &&
          candidate.canonicalUrl === resource.uri,
      );
      if (held && (access === "read" || held.access === "write")) {
        repositories.push({ ...held, ref, access });
        continue;
      }
      const fullName = gitHubFullName(resource.uri);
      if (all && (access === "read" || all === "write") && fullName) {
        repositories.push({
          repositoryId: resource.repositoryId,
          fullName,
          canonicalUrl: resource.uri,
          ref,
          access,
          selectionGeneration: snapshot.selectionGeneration,
        });
      }
    }
    if (repositories.length === 0 && (requested.length > 0 || !all)) return [];
    if (!partialAccess && repositories.length < requested.length) return [];
    return [{ ...delegation, personalGitHubRepositorySelection: { ...snapshot, repositories } }];
  });
}

/** The owner whose Your GitHub delegation no longer covers all these repositories after the fit. */
export function narrowedPersonalGitHubOwner(
  before: readonly McpPersonalConnectionDelegation[],
  after: readonly McpPersonalConnectionDelegation[],
  resources: readonly unknown[],
): string | null {
  const original = before.find(isPersonalGitHubDelegation);
  if (!original) return null;
  const fitted = after.find(isPersonalGitHubDelegation);
  return fitted && coversEveryRepository(fitted, resources) ? null : original.ownerSubjectId;
}

/**
 * The delegations with the chat's own one for the same person (see
 * `ownPersonalGitHubDelegation`) where that is better for the chat's
 * repositories (see `isBetterFit`).
 */
export function withOwnPersonalGitHubDelegation(
  delegations: McpPersonalConnectionDelegation[],
  own: McpPersonalConnectionDelegation | null,
): McpPersonalConnectionDelegation[] {
  if (!own) return delegations;
  const current = delegations.find(isPersonalGitHubDelegation);
  if (current && !isBetterFit(own, current)) return delegations;
  return [...delegations.filter((delegation) => delegation !== current), own];
}

/**
 * On the same connection the newer selection wins, however many repositories the
 * other lists: with selected repositories, the authority check refuses all of an
 * outdated one. Otherwise the one that covers more of the chat's repositories.
 */
function isBetterFit(
  candidate: McpPersonalConnectionDelegation,
  current: McpPersonalConnectionDelegation,
): boolean {
  const next = candidate.personalGitHubRepositorySelection;
  const held = current.personalGitHubRepositorySelection;
  if (next && held && candidate.connectionId === current.connectionId) {
    const newer =
      next.connectionAuthorityGeneration - held.connectionAuthorityGeneration ||
      next.selectionGeneration - held.selectionGeneration;
    if (newer !== 0) return newer > 0;
  }
  return coveredRepositories(candidate) > coveredRepositories(current);
}

function isPersonalGitHubDelegation(delegation: McpPersonalConnectionDelegation): boolean {
  return (
    delegation.connectionType === "github_personal" &&
    delegation.personalGitHubRepositorySelection !== undefined
  );
}

function coveredRepositories(fitted: McpPersonalConnectionDelegation): number {
  return fitted.personalGitHubRepositorySelection?.repositories.length ?? 0;
}

/** For a delegation already fitted to `resources`, which has one entry per covered repository. */
function coversEveryRepository(
  fitted: McpPersonalConnectionDelegation,
  resources: readonly unknown[],
): boolean {
  return coveredRepositories(fitted) >= personalGitHubResources(resources).requested.length;
}

function personalGitHubResources(resources: readonly unknown[]): {
  requested: RepositoryResource[];
  unreadable: boolean;
} {
  const requested: RepositoryResource[] = [];
  let unreadable = false;
  for (const stored of resources) {
    const parsed = ResourceRef.safeParse(stored);
    if (!parsed.success) unreadable = true;
    else if (parsed.data.kind === "repository" && parsed.data.connectionType === "github_personal")
      requested.push(parsed.data);
  }
  return { requested, unreadable };
}

/** True when the session has Your GitHub repositories but no delegation for them. */
export function lacksPersonalGitHubForResources(
  delegations: readonly McpPersonalConnectionDelegation[],
  resources: readonly unknown[],
): boolean {
  return (
    !delegations.some(isPersonalGitHubDelegation) &&
    personalGitHubResources(resources).requested.length > 0
  );
}

/**
 * The receiving session's own Your GitHub delegation for the same person,
 * fitted to its repositories: what that person already gave this chat, so a
 * message from a session with fewer repositories doesn't take this chat's
 * GitHub away. The best fit (see `isBetterFit`), the newest among equals; null
 * when none covers any repository.
 */
export function ownPersonalGitHubDelegation(
  history: readonly (readonly McpPersonalConnectionDelegation[])[],
  ownerSubjectId: string,
  resources: readonly unknown[],
  partialAccess: boolean,
): McpPersonalConnectionDelegation | null {
  let best: McpPersonalConnectionDelegation | null = null;
  for (const delegations of history) {
    const own = delegations.find(
      (delegation) =>
        delegation.ownerSubjectId === ownerSubjectId && isPersonalGitHubDelegation(delegation),
    );
    if (!own) continue;
    const [fitted] = projectPersonalGitHubDelegationsOntoResources([own], resources, partialAccess);
    if (fitted && (!best || isBetterFit(fitted, best))) best = fitted;
  }
  return best;
}

function gitHubFullName(uri: string): string | null {
  try {
    const url = new URL(uri);
    if (url.hostname !== "github.com") return null;
    const clonePath = url.pathname.split("/").filter(Boolean).join("/");
    // The same name the worker derives: a clone URL's ".git" is not part of it.
    const path = clonePath.endsWith(".git") ? clonePath.slice(0, -4) : clonePath;
    return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(path) ? path : null;
  } catch {
    return null;
  }
}

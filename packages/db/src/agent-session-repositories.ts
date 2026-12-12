/**
 * An agent's repositories in a new chat of the agent (docs/agents.md,
 * "Repositories"): every chat it starts with, a schedule's or event's run, a
 * Slack chat or a delegated one opens all of them that are on. One turned off
 * (`enabled: false`) stays on the agent and no chat or run opens it.
 *
 * Each is attached as the repository picker binds a GitHub repository, best
 * effort (`optional`), so one GitHub can no longer clone leaves the chat
 * going. Only repositories the workspace's GitHub allowlist offers now, through
 * the installation saved with them, are attached (`allowed`). A repository the
 * chat already has (any ref, or the same GitHub repository under another
 * name), one a parent chat removed (under any name), and one whose folder
 * another resource already uses are left as they are.
 */
import {
  agentRepositoriesFrom,
  agentRepositoryOn,
  defaultRepositoryMountPath,
  findSessionRemovedRepositoryResource,
  githubRepositoryIdOf,
  resourceMountPath,
  resourceMountPathCollisionKey,
  resourcesIncludeRepository,
  type AgentRepository,
  type RepositoryResourceRef,
  type ResourceRef,
  type SessionRemovedRepository,
} from "@opengeni/contracts";

/** The allowlist key of a repository: installation and repository id. */
export function agentRepositoryAllowKey(repository: {
  githubInstallationId: number;
  githubRepositoryId: number;
}): string {
  return `${repository.githubInstallationId}:${repository.githubRepositoryId}`;
}

/** The resource one agent repository is attached as. */
export function agentRepositoryResource(repository: AgentRepository): RepositoryResourceRef {
  const uri = `https://github.com/${repository.fullName}.git`;
  return {
    kind: "repository",
    uri,
    ref: repository.defaultBranch,
    provider: "github",
    mountPath: defaultRepositoryMountPath(uri, "github"),
    githubRepositoryId: repository.githubRepositoryId,
    githubInstallationId: repository.githubInstallationId,
    optional: true,
  };
}

/** The stored agent repositories that are on and can be attached, as resources. */
export function agentRepositoriesToAttach(stored: readonly unknown[]): AgentRepository[] {
  return agentRepositoriesFrom(stored).filter((repository) => {
    if (!agentRepositoryOn(repository)) return false;
    try {
      agentRepositoryResource(repository);
      return true;
    } catch {
      return false;
    }
  });
}

/** Whether these resources already hold this GitHub repository, under any name. */
export function resourcesIncludeGitHubRepositoryId(
  resources: readonly unknown[],
  githubRepositoryId: number,
): boolean {
  return resources.some(
    (resource) =>
      Boolean(resource) &&
      typeof resource === "object" &&
      (resource as Partial<RepositoryResourceRef>).kind === "repository" &&
      // Either connection's shape: the GitHub App's or Your GitHub's.
      githubRepositoryIdOf(resource as Partial<RepositoryResourceRef>) === githubRepositoryId,
  );
}

/** The chat's resources with the agent's allowed repositories added after them. */
export function withAgentRepositoryResources(
  resources: readonly ResourceRef[],
  repositories: readonly AgentRepository[],
  allowed: ReadonlySet<string>,
  removed: readonly SessionRemovedRepository[],
): ResourceRef[] {
  const out = [...resources];
  const folders = new Set(
    resources.map((resource) => resourceMountPathCollisionKey(resourceMountPath(resource))),
  );
  for (const repository of repositories) {
    if (!allowed.has(agentRepositoryAllowKey(repository))) continue;
    const resource = agentRepositoryResource(repository);
    if (resourcesIncludeRepository(out, resource.uri)) continue;
    if (resourcesIncludeGitHubRepositoryId(out, repository.githubRepositoryId)) continue;
    if (findSessionRemovedRepositoryResource(removed, resource)) continue;
    const folder = resourceMountPathCollisionKey(resourceMountPath(resource));
    if (folders.has(folder)) continue;
    folders.add(folder);
    out.push(resource);
  }
  return out;
}

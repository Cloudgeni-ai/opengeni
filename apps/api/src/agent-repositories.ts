/**
 * An agent's repositories (docs/agents.md, "Repositories") as they are saved:
 * each one in the workspace's GitHub connection, stored with GitHub's own
 * name, ids and default branch.
 *
 * A repository the agent already has is kept as it is, even when the GitHub
 * connection no longer lists it (it is skipped when a chat starts instead),
 * so an unrelated change to the list never fails on it. A new one must be in
 * the connection; the error names the ones that aren't.
 */
import {
  agentRepositoriesFrom,
  type AgentRepository,
  type AgentRepositoryInput,
} from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";

import { listWorkspaceGitHubRepositories } from "./github-access";
import { ApiHttpError } from "./http/api-error";

/** The workspace's GitHub repositories, as the save checks them. */
export function workspaceRepositoryCatalog(deps: ApiRouteDeps, workspaceId: string) {
  return () => listWorkspaceGitHubRepositories(deps, workspaceId);
}

type CatalogRepository = Awaited<ReturnType<typeof listWorkspaceGitHubRepositories>>[number];

export async function agentRepositoriesForSave(
  /** Read only when a repository is new to the agent. */
  catalog: () => Promise<readonly CatalogRepository[]>,
  requested: readonly AgentRepositoryInput[],
  /** The agent's stored list, when it already exists. */
  current: readonly unknown[] = [],
): Promise<AgentRepository[]> {
  const kept = new Map(
    agentRepositoriesFrom(current).map((repository) => [repositoryKey(repository), repository]),
  );
  const seen = new Set<number>();
  const wanted = requested.filter((repository) => {
    if (seen.has(repository.githubRepositoryId)) return false;
    seen.add(repository.githubRepositoryId);
    return true;
  });
  const added = wanted.filter((repository) => !kept.has(repositoryKey(repository)));
  const offered =
    added.length > 0
      ? new Map(
          (await catalog()).map((repository) => [
            `${repository.installationId}:${repository.id}`,
            repository,
          ]),
        )
      : new Map<string, CatalogRepository>();
  const missing: string[] = [];
  const saved: AgentRepository[] = [];
  for (const repository of wanted) {
    const key = repositoryKey(repository);
    const existing = kept.get(key);
    if (existing) {
      saved.push(existing);
      continue;
    }
    const found = offered.get(key);
    if (!found) {
      missing.push(repository.fullName?.trim() || `#${repository.githubRepositoryId}`);
      continue;
    }
    saved.push({
      fullName: found.fullName,
      githubRepositoryId: found.id,
      githubInstallationId: found.installationId,
      defaultBranch: found.defaultBranch,
    });
  }
  if (missing.length > 0) {
    throw new ApiHttpError(422, {
      code: "validation_failed",
      message: `${missing.join(", ")} ${missing.length === 1 ? "isn't" : "aren't"} in this workspace's GitHub connection. Share ${missing.length === 1 ? "it" : "them"} with Opengeni on GitHub, or choose another.`,
      retryable: false,
    });
  }
  return saved;
}

function repositoryKey(repository: {
  githubInstallationId: number;
  githubRepositoryId: number;
}): string {
  return `${repository.githubInstallationId}:${repository.githubRepositoryId}`;
}

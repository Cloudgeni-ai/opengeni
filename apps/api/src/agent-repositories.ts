/**
 * An agent's repositories (docs/agents.md, "Repositories") as they are saved:
 * each one in the workspace's GitHub connection, stored with GitHub's own
 * name, ids and default branch.
 *
 * A repository the agent already has is kept as it is, even when the GitHub
 * connection no longer lists it (it is skipped when a chat starts instead),
 * so an unrelated change to the list never fails on it. A new one must be in
 * the connection; the error names the ones that aren't. Whenever the
 * connection is read, every repository it lists takes GitHub's current name
 * and default branch, so a renamed repository catches up on the next save.
 *
 * Each is on or off (`enabled`). A request that says neither keeps the state
 * one the agent has, and adds a new one on. Off is stored as
 * `enabled: false`; on is stored without the field, as before.
 *
 * Adding a repository needs `github:use`, as the repository picker does.
 */
import {
  agentRepositoriesFrom,
  agentRepositoryOn,
  type AgentRepository,
  type AgentRepositoryInput,
} from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";

import { githubRepositoryListRouteError, listWorkspaceGitHubRepositories } from "./github-access";
import { ApiHttpError } from "./http/api-error";

/** The workspace's GitHub repositories, as the save checks them. */
export function workspaceRepositoryCatalog(deps: ApiRouteDeps, workspaceId: string) {
  return async () => {
    try {
      return await listWorkspaceGitHubRepositories(deps, workspaceId);
    } catch (error) {
      throw githubRepositoryListRouteError(error);
    }
  };
}

type CatalogRepository = Awaited<ReturnType<typeof listWorkspaceGitHubRepositories>>[number];

export async function agentRepositoriesForSave(
  /** Read only when a repository is new to the agent. */
  catalog: () => Promise<readonly CatalogRepository[]>,
  requested: readonly AgentRepositoryInput[],
  /** The agent's stored list, when it already exists. */
  current: readonly unknown[] = [],
  /** Whether the caller may add repositories (`github:use`). */
  canAdd = true,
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
  if (added.length > 0 && !canAdd) {
    throw new ApiHttpError(403, {
      code: "forbidden",
      message: "Adding repositories to an agent needs access to this workspace's GitHub.",
      retryable: false,
    });
  }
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
    const found = offered.get(key);
    const existing = kept.get(key);
    const on = repository.enabled ?? (existing ? agentRepositoryOn(existing) : true);
    if (existing) {
      saved.push(withOn(found ? catalogRepository(found) : existing, on));
      continue;
    }
    if (!found) {
      missing.push(repository.fullName?.trim() || `#${repository.githubRepositoryId}`);
      continue;
    }
    saved.push(withOn(catalogRepository(found), on));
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

/** The repository stored on or off: off as `enabled: false`, on without the field. */
function withOn(repository: AgentRepository, on: boolean): AgentRepository {
  const rest = { ...repository };
  delete rest.enabled;
  return on ? rest : { ...rest, enabled: false };
}

function catalogRepository(found: CatalogRepository): AgentRepository {
  return {
    fullName: found.fullName,
    githubRepositoryId: found.id,
    githubInstallationId: found.installationId,
    defaultBranch: found.defaultBranch,
  };
}

function repositoryKey(repository: {
  githubInstallationId: number;
  githubRepositoryId: number;
}): string {
  return `${repository.githubInstallationId}:${repository.githubRepositoryId}`;
}

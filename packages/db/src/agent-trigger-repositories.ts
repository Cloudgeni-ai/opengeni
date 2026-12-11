/**
 * Which repositories an agent's GitHub trigger starts in (docs/agents.md,
 * "Repositories"). An agent with repositories of its own works in those: a
 * GitHub trigger of it that names no repositories itself (no `equals`, `in`
 * or `contains` condition on `data.repository.full_name`) starts only for
 * events about one of them. A trigger that names its own keeps them, and an
 * agent with no repositories keeps starting in every repository, as before.
 * An event about no repository (none in its data) is never held back.
 *
 * Only the repositories that are on count: an event about one turned off
 * doesn't start it, and with every one off it starts for none (only events
 * about no repository), never again for every repository.
 * That holds for a trigger that names its own too: an event about one of the
 * agent's repositories that is off doesn't start it
 * (`agentTriggerRepositoriesOff`).
 */
import { agentRepositoriesFrom, agentRepositoryOn, type EventCondition } from "@opengeni/contracts";

const REPOSITORY_FIELD = "data.repository.full_name";
const NARROWING_OPERATORS = new Set(["equals", "in", "contains"]);

/**
 * The GitHub repository ids a trigger is held to, or null when it isn't held
 * to the agent's repositories.
 */
export function agentTriggerRepositoryIds(
  sourceKind: string,
  storedAgentRepositories: unknown,
  conditions: readonly EventCondition[],
): ReadonlySet<number> | null {
  if (sourceKind !== "github" || !Array.isArray(storedAgentRepositories)) return null;
  const repositories = agentRepositoriesFrom(storedAgentRepositories);
  if (repositories.length === 0) return null;
  if (
    conditions.some(
      (condition) => condition.field === REPOSITORY_FIELD && NARROWING_OPERATORS.has(condition.op),
    )
  ) {
    return null;
  }
  return new Set(
    repositories.filter(agentRepositoryOn).map((repository) => repository.githubRepositoryId),
  );
}

/** Whether an event is about one of these repositories, or about none at all. */
export function eventInRepositories(
  data: Record<string, unknown>,
  repositoryIds: ReadonlySet<number>,
): boolean {
  const id = eventRepositoryId(data);
  return id === null || repositoryIds.has(id);
}

/**
 * The GitHub repository ids of the agent's repositories that are off, which
 * none of its GitHub triggers starts for, whether or not it names its own.
 */
export function agentTriggerRepositoriesOff(
  sourceKind: string,
  storedAgentRepositories: unknown,
): ReadonlySet<number> {
  if (sourceKind !== "github" || !Array.isArray(storedAgentRepositories)) return new Set();
  return new Set(
    agentRepositoriesFrom(storedAgentRepositories)
      .filter((repository) => !agentRepositoryOn(repository))
      .map((repository) => repository.githubRepositoryId),
  );
}

/** Whether an event is about one of these repositories (never when about none). */
export function eventAboutRepositories(
  data: Record<string, unknown>,
  repositoryIds: ReadonlySet<number>,
): boolean {
  const id = eventRepositoryId(data);
  return id !== null && repositoryIds.has(id);
}

function eventRepositoryId(data: Record<string, unknown>): number | null {
  const repository = data.repository;
  if (!repository || typeof repository !== "object" || Array.isArray(repository)) return null;
  const id = (repository as Record<string, unknown>).id;
  return typeof id === "number" ? id : null;
}

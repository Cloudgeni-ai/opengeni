/**
 * An agent's GitHub triggers per repository (docs/agents.md, Repositories):
 * a shared trigger covers every repository GitHub shares with Opengeni, and a
 * repository is set up differently by leaving it out of one (a `not_in`
 * condition on `data.repository.full_name`) or by a trigger of its own (one
 * narrowed to chosen repositories). Nothing is stored beyond the triggers
 * themselves. Pure.
 */
import type { ScheduledTask, UpdateScheduledTaskRequest } from "@opengeni/sdk";

import { AGENT_TRIGGER_REPOSITORY_FIELD } from "./agent-trigger-model";
import { repositoryConditionHolds, repositoryConditionNames } from "./agent-trigger-words";

type Task = Pick<ScheduledTask, "id" | "status" | "events">;
type Condition = { field: string; op: string; value?: unknown };

/** At most this many repositories left out of one trigger, the size of a condition's list. */
export const AGENT_REPOSITORIES_LEFT_OUT_MAX = 50;

function onRepository(condition: Condition): boolean {
  return condition.field.trim() === AGENT_TRIGGER_REPOSITORY_FIELD;
}

function leavesOut(condition: Condition): boolean {
  return onRepository(condition) && (condition.op === "not_equals" || condition.op === "not_in");
}

/** Any repository condition that is not an exclusion narrows the event (`equals`, `in`, `contains`). */
function narrowsTo(condition: Condition): boolean {
  return onRepository(condition) && !leavesOut(condition) && condition.op !== "exists";
}

function gitHubListens(task: Pick<Task, "events">) {
  return (task.events?.triggers ?? []).filter((trigger) => trigger.sourceKind === "github");
}

/** The trigger listens on GitHub. */
export function agentTriggerOnGitHub(task: Pick<Task, "events">): boolean {
  return gitHubListens(task).length > 0;
}

/**
 * A shared trigger: it listens on GitHub and none of its GitHub events is
 * narrowed to chosen repositories, so it covers every repository but the ones
 * it leaves out.
 */
export function agentTriggerIsShared(task: Pick<Task, "events">): boolean {
  const listens = gitHubListens(task);
  return listens.length > 0 && listens.every((listen) => !listen.conditions.some(narrowsTo));
}

/** The repositories a shared trigger leaves out: the ones every one of its GitHub events excludes. */
export function agentTriggerLeftOut(task: Pick<Task, "events">): string[] {
  const each = gitHubListens(task).map(
    (listen) => new Set(listen.conditions.filter(leavesOut).flatMap(repositoryConditionNames)),
  );
  const first = each[0];
  if (!first) return [];
  return [...first].filter((name) => each.every((names) => names.has(name)));
}

/** Whether the trigger's GitHub events from this repository get through. */
export function agentTriggerCovers(task: Pick<Task, "events">, fullName: string): boolean {
  return gitHubListens(task).some((listen) =>
    listen.conditions.every((condition) => repositoryConditionHolds(condition, fullName)),
  );
}

/**
 * A trigger's events, saved whole, with exactly these repositories left out
 * of each GitHub event (none puts every repository back). Everything else
 * about its events and run policy stays as saved.
 */
export function agentTriggerEventsLeavingOut(
  task: Pick<Task, "events">,
  leftOut: readonly string[],
): NonNullable<UpdateScheduledTaskRequest["events"]> {
  const events = task.events;
  const names = [...new Set(leftOut)];
  return {
    triggers: (events?.triggers ?? []).map((trigger) => ({
      sourceId: trigger.sourceId,
      eventTypes: [...trigger.eventTypes],
      conditions:
        trigger.sourceKind === "github"
          ? [
              ...trigger.conditions.filter((condition) => !leavesOut(condition)),
              ...(names.length > 0
                ? [{ field: AGENT_TRIGGER_REPOSITORY_FIELD, op: "not_in" as const, value: names }]
                : []),
            ]
          : trigger.conditions.map((condition) => ({ ...condition })),
      includeOwnEvents: trigger.includeOwnEvents,
      ...(trigger.arguments && Object.keys(trigger.arguments).length > 0
        ? { arguments: { ...trigger.arguments } }
        : {}),
    })),
    ...(events
      ? {
          maxRunsPerHour: events.maxRunsPerHour,
          once: events.once,
          // Absent from older servers: then they stay as saved.
          ...(events.runPerSubject !== undefined ? { runPerSubject: events.runPerSubject } : {}),
          ...(events.quietSeconds !== undefined ? { quietSeconds: events.quietSeconds } : {}),
        }
      : {}),
  };
}

/** One of the agent's GitHub triggers. */
export interface AgentRepositoryTrigger {
  task: Task;
  /**
   * Its GitHub events in a word or two ("mentions"): all of them, or only
   * the ones that reach one repository (`owner/name`); empty when none does.
   */
  short: (fullName?: string) => string;
}

export interface AgentRepositorySetup<R extends AgentRepositoryTrigger = AgentRepositoryTrigger> {
  /** `owner/name`. */
  fullName: string;
  /** Each shared trigger, and whether it leaves this repository out. */
  shared: { trigger: R; leftOut: boolean }[];
  /** Triggers narrowed to chosen repositories that include this one. */
  own: R[];
  /** It is left out of a shared trigger or has a trigger of its own. */
  different: boolean;
  /** What a different repository's row says: "Mentions only", "Off". Empty when it follows all repositories. */
  note: string;
}

function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function noteOf(labels: readonly string[], none: string): string {
  const said = [...new Set(labels.filter(Boolean))];
  if (said.length === 0) return none;
  return sentenceCase(said.length === 1 ? `${said[0]} only` : said.join(", "));
}

/** What the "All repositories" row says: the shared triggers that are on, "Pull requests, mentions". */
export function agentRepositoriesSharedNote(triggers: readonly AgentRepositoryTrigger[]): string {
  const labels = triggers
    .filter(({ task }) => task.status === "active" && agentTriggerIsShared(task))
    .map((trigger) => trigger.short());
  const said = [...new Set(labels.filter(Boolean))];
  return said.length > 0 ? sentenceCase(said.join(", ")) : "Nothing on";
}

/**
 * Each repository GitHub shares with Opengeni against the agent's GitHub
 * triggers: which shared ones leave it out, which narrowed ones include it,
 * and what its row says when that makes it different.
 */
export function agentRepositorySetups<R extends AgentRepositoryTrigger>(
  repositories: readonly { fullName: string }[],
  triggers: readonly R[],
): AgentRepositorySetup<R>[] {
  const sharedTriggers = triggers.filter(({ task }) => agentTriggerIsShared(task));
  const narrowed = triggers.filter(
    ({ task }) => agentTriggerOnGitHub(task) && !agentTriggerIsShared(task),
  );
  return repositories.map(({ fullName }) => {
    const shared = sharedTriggers.map((trigger) => ({
      trigger,
      leftOut: agentTriggerLeftOut(trigger.task).includes(fullName),
    }));
    const own = narrowed.filter(({ task }) => agentTriggerCovers(task, fullName));
    // A shared trigger can also leave it out of only some of its events.
    const different =
      own.length > 0 ||
      shared.some(({ trigger, leftOut }) => leftOut || trigger.short(fullName) !== trigger.short());
    const starts = [
      ...shared.filter((entry) => !entry.leftOut).map((entry) => entry.trigger),
      ...own,
    ].filter(({ task }) => task.status === "active");
    return {
      fullName,
      shared,
      own,
      different,
      note: different
        ? noteOf(
            starts.map((trigger) => trigger.short(fullName)),
            "Off",
          )
        : "",
    };
  });
}

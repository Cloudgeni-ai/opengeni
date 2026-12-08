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

/** The repositories each GitHub event of the trigger excludes, in the events' order. */
function leftOutOfEach(task: Pick<Task, "events">): string[][] {
  return gitHubListens(task).map((listen) => [
    ...new Set(listen.conditions.filter(leavesOut).flatMap(repositoryConditionNames)),
  ]);
}

/** The repositories a shared trigger leaves out: the ones every one of its GitHub events excludes. */
export function agentTriggerLeftOut(task: Pick<Task, "events">): string[] {
  const each = leftOutOfEach(task);
  const first = each[0];
  if (!first) return [];
  return first.filter((name) => each.every((names) => names.includes(name)));
}

/**
 * The repositories at least one of the trigger's GitHub events excludes. A
 * repository here but not in {@link agentTriggerLeftOut} is left out of only
 * some of its events, which still makes it different and resettable.
 */
export function agentTriggerLeftOutAnywhere(task: Pick<Task, "events">): string[] {
  return [...new Set(leftOutOfEach(task).flat())];
}

/** Whether one more repository can be left out: no GitHub event that would gain it is already full. */
export function agentTriggerCanLeaveOut(task: Pick<Task, "events">, fullName: string): boolean {
  return leftOutOfEach(task).every(
    (names) => names.includes(fullName) || names.length < AGENT_REPOSITORIES_LEFT_OUT_MAX,
  );
}

/** Whether the trigger's GitHub events from this repository get through. */
export function agentTriggerCovers(task: Pick<Task, "events">, fullName: string): boolean {
  return gitHubListens(task).some((listen) =>
    listen.conditions.every((condition) => repositoryConditionHolds(condition, fullName)),
  );
}

/** One change to the repositories a trigger leaves out. */
export type AgentRepositoryChange =
  /** Leave this repository out of every GitHub event. */
  | { leaveOut: string }
  /** Put this repository back into every GitHub event. */
  | { putBack: string }
  /** Put every repository back. */
  | "put_back_all";

/**
 * A trigger's events for a save that changes one repository: each GitHub
 * event keeps its own exclusions and only the named repository is added to
 * or removed from them, so an event that leaves out another repository still
 * does. An event the change doesn't touch is sent exactly as saved.
 *
 * Only the triggers are sent. The run policy (runs per hour, run once, one
 * run per subject, the quiet period) is left out on purpose: the server keeps
 * what is saved when a field is absent, and sending `once` again would re-arm
 * a run-once trigger that already ran.
 */
export function agentTriggerEventsWith(
  task: Pick<Task, "events">,
  change: AgentRepositoryChange,
): NonNullable<UpdateScheduledTaskRequest["events"]> {
  return {
    triggers: (task.events?.triggers ?? []).map((trigger) => {
      const saved = trigger.conditions.map((condition) => ({ ...condition }));
      const before = [
        ...new Set(trigger.conditions.filter(leavesOut).flatMap(repositoryConditionNames)),
      ];
      const after =
        change === "put_back_all"
          ? []
          : "putBack" in change
            ? before.filter((name) => name !== change.putBack)
            : before.includes(change.leaveOut)
              ? before
              : [...before, change.leaveOut];
      const changed = trigger.sourceKind === "github" && after.length !== before.length;
      return {
        sourceId: trigger.sourceId,
        eventTypes: [...trigger.eventTypes],
        conditions: changed
          ? [
              ...saved.filter((condition) => !leavesOut(condition)),
              ...(after.length > 0
                ? [{ field: AGENT_TRIGGER_REPOSITORY_FIELD, op: "not_in" as const, value: after }]
                : []),
            ]
          : saved,
        includeOwnEvents: trigger.includeOwnEvents,
        ...(trigger.arguments && Object.keys(trigger.arguments).length > 0
          ? { arguments: { ...trigger.arguments } }
          : {}),
      };
    }),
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
  /** It is left out of a shared trigger (or of some of its events) or has a trigger of its own. */
  different: boolean;
  /** A shared trigger excludes it from at least one event, so Reset has something to put back. */
  resettable: boolean;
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
    const resettable = sharedTriggers.some(({ task }) =>
      agentTriggerLeftOutAnywhere(task).includes(fullName),
    );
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
      resettable,
      note: different
        ? noteOf(
            starts.map((trigger) => trigger.short(fullName)),
            "Off",
          )
        : "",
    };
  });
}

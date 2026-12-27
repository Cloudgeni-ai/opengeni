// The rules for agent tasks (docs/design/agent-tasks.md) that need no database.
//
// One rule decides who acts when work stands still. For every open task that
// stands still, exactly one chat is responsible for the next step: the nearest
// one, starting with the owner and going up through the askers, that can go on
// and hasn't been told of this standstill in a turn that ended normally. If no
// chat is left, the task is shown to the person who asked.
//
// Everything here is worked out from facts that are read, never stored.

export type TaskState = "open" | "done" | "dropped";

/**
 * What the owner's chat does for its tasks. `goes` includes a chat that works,
 * will be continued, or waits for a person or for something outside. `stopped`
 * and `gave_up` carry the name of the event, so that a second stop is new.
 */
export type OwnerNow =
  | { kind: "nobody" }
  | { kind: "goes" }
  /** Paused, archived, cancelled, failed, over a limit or without model capacity. */
  | { kind: "stopped"; event: string }
  /** It can still be told things, but isn't continued on its own tasks. */
  | { kind: "gave_up"; event: string };

export type TaskFacts = {
  state: TaskState;
  /** Something it needs, or something under it, is open. */
  waits: boolean;
  owner: OwnerNow;
  /** Rises with every change of owner. */
  ownerEpoch: number;
  /** Rises each time the task is settled or opened again. */
  settledRevision: number;
  /** Rises each time the last thing it waited for is settled. */
  readyRevision: number;
};

/**
 * The name of the standstill a task is in, or null. A task that waits for others
 * doesn't stand still itself: one of those does, or something moves.
 */
export function standstill(task: TaskFacts): string | null {
  if (task.state !== "open" || task.waits || task.owner.kind === "goes") return null;
  const why = task.owner.kind === "nobody" ? "nobody" : `${task.owner.kind}:${task.owner.event}`;
  return `${task.ownerEpoch}.${task.settledRevision}.${task.readyRevision}/${why}`;
}

/** Names a result, so that each asker is told of it once. */
export function resultName(task: Pick<TaskFacts, "state" | "settledRevision">): string {
  return `${task.state}.${task.settledRevision}`;
}

/** Names what the owner has to know before it works on a task or settles it. */
export function assignmentName(
  task: Pick<TaskFacts, "ownerEpoch" | "settledRevision"> & {
    textRevision: number;
    /** Rises each time the last task it needs is settled, also after one was opened again. */
    needsRevision: number;
  },
): string {
  return [task.ownerEpoch, task.textRevision, task.settledRevision, task.needsRevision].join(".");
}

/** One chat on the way up from a task that stands still: who asked for it, who asked for that. */
export type Asker = {
  /** Not stopped or deleted. A chat that waits for a person's answer can go on after it. */
  canGoOn: boolean;
  /** It owns the task and gave up on it, so there is nothing to tell. */
  gaveUpOnIt: boolean;
  /**
   * Whether it was told of this standstill, in the place it still has: in the
   * turn that runs now, or in one that ended normally. A turn that was cut off
   * doesn't count.
   */
  told: "no" | "running" | "ended";
  /** It chose to wait and will be started again. */
  waits: boolean;
};

/**
 * The chat responsible for a task that stands still, and whether it still has to
 * be told. Null when no chat is left.
 */
export function responsibleAsker(
  askers: readonly Asker[],
): { index: number; tell: boolean } | null {
  for (const [index, asker] of askers.entries()) {
    if (!asker.canGoOn || asker.gaveUpOnIt) continue;
    if (asker.told === "ended" && !asker.waits) continue;
    return { index, tell: asker.told === "no" };
  }
  return null;
}

/** A problem never waits longer than this to be told together with others. */
export const PROBLEMS_WAIT_AT_MOST_MS = 60 * 60_000;

/**
 * What an asker hears of one group of tasks, now or not yet. Results come
 * together, when the last task of the group is settled. Problems, which are
 * dropped tasks and those that stand still, don't wait for that: they are told
 * at the 1st, 2nd, 4th, 8th and so on, and at the latest an hour after the last
 * ones. What is untold comes along with either.
 */
export function groupIsDue(group: {
  untoldResults: number;
  untoldProblems: number;
  /** Told to the present asker. */
  problemsTold: number;
  /** Since the asker last heard of the group, or null. */
  msSinceTold: number | null;
  allSettled: boolean;
}): boolean {
  if (group.untoldProblems > 0) {
    if (group.untoldProblems >= group.problemsTold) return true;
    if (group.msSinceTold === null || group.msSinceTold >= PROBLEMS_WAIT_AT_MOST_MS) return true;
  }
  return group.allSettled && group.untoldResults + group.untoldProblems > 0;
}

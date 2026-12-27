// The rules for agent tasks (docs/design/agent-tasks.md) that need no database.
// Everything here is worked out from facts that are read, never stored.

export type TaskState = "open" | "done" | "dropped";

/**
 * Whether a chat can take its next step by itself: `goes`, `person` while it
 * waits for a person's answer or approval, and `stopped` when a known fact
 * says it can't go on (paused, archived, cancelled, failed, over a limit or
 * without model capacity). Silence is never such a fact.
 */
export type ChatCan = "goes" | "person" | "stopped";

export type TaskFacts = {
  id: string;
  state: TaskState;
  /** Rises each time the task is settled or opened again. */
  settledRevision: number;
  /** Rises with every change of owner. */
  ownerEpoch: number;
  /** Null when nobody owns the task. */
  owner: ChatCan | null;
  /** A task it needs is open. */
  waitsForNeed: boolean;
  /** A task under it is open. */
  waitsForUnder: boolean;
  /**
   * The owner epoch of the task it is under, or 0 for a top task. A new owner
   * there is a new asker, who has been told nothing yet.
   */
  askerEpoch: number;
  /** The key of the last thing its asker was told about it. */
  askerTold: string | null;
};

/** Something about one task that its asker can act on. */
export type AskerItem = {
  taskId: string;
  /** Names this exact result, stop or free state and asker, so it is told once to each. */
  key: string;
  /** The task was dropped, or its owner can't go on. */
  problem: boolean;
};

/** Nothing is in the task's way, and its owner can go on. */
export function taskGoes(task: TaskFacts): boolean {
  return (
    task.state === "open" && task.owner === "goes" && !task.waitsForNeed && !task.waitsForUnder
  );
}

/**
 * What a task has to say to its asker now, told or not. An open task that
 * still waits for a need has nothing to act on. One whose owner can't go on
 * counts even while tasks under it are open, because nobody hears of those.
 */
export function askerItem(task: TaskFacts): AskerItem | null {
  const item = (what: string, problem: boolean) => ({
    taskId: task.id,
    key: `${task.askerEpoch}/${what}`,
    problem,
  });
  if (task.state !== "open") {
    return item(`${task.state}:${task.settledRevision}`, task.state === "dropped");
  }
  if (task.waitsForNeed) return null;
  if (task.owner === "stopped") return item(`stopped:${task.ownerEpoch}`, true);
  if (task.owner === null && !task.waitsForUnder) return item(`free:${task.ownerEpoch}`, false);
  return null;
}

export function untoldItem(task: TaskFacts): AskerItem | null {
  const item = askerItem(task);
  return item && item.key !== task.askerTold ? item : null;
}

/**
 * Problems reach the asker before the group has come to rest: at the 1st,
 * 2nd, 4th, 8th and so on. Each such message holds everything not yet told,
 * so any number of failures costs at most 1 + log2(failures) of them.
 */
export function problemsAreDue(untoldProblems: number, problemsTold: number): boolean {
  return untoldProblems >= Math.max(1, problemsTold);
}

export type GroupNews = { reason: "problems" | "rest"; items: AskerItem[] };

/**
 * The news a group has for its asker, or null. `rests` is read only when it
 * decides, since finding out may follow links to other groups.
 */
export function groupNews(input: {
  untold: AskerItem[];
  /** Told to the present asker. */
  problemsTold: number;
  rests: () => boolean;
}): GroupNews | null {
  if (input.untold.length === 0) return null;
  const problems = input.untold.filter((item) => item.problem).length;
  if (problemsAreDue(problems, input.problemsTold)) {
    return { reason: "problems", items: input.untold };
  }
  return input.rests() ? { reason: "rest", items: input.untold } : null;
}

/**
 * Whether something will still happen in a group without its asker: it, or a
 * group it waits for, has a task that goes. Links between groups may form a
 * circle even though links between tasks never do, so this only looks for a
 * way to a task that goes; a circle where nothing goes rests.
 */
export function groupMoves<Group>(
  start: Group,
  graph: { goes: (group: Group) => boolean; waitsFor: (group: Group) => Iterable<Group> },
): boolean {
  const seen = new Set<Group>([start]);
  const next = [start];
  while (next.length > 0) {
    const group = next.pop()!;
    if (graph.goes(group)) return true;
    for (const other of graph.waitsFor(group)) {
      if (seen.has(other)) continue;
      seen.add(other);
      next.push(other);
    }
  }
  return false;
}

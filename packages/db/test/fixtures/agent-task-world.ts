// Agent tasks in memory, written the plain way: every answer is worked out from
// all tasks each time. It is the measure the database version is held to, so it
// must stay simple rather than fast.
import {
  askerItem,
  groupMoves,
  groupNews,
  taskGoes,
  untoldItem,
  type ChatCan,
  type GroupNews,
  type TaskFacts,
  type TaskState,
} from "../../src/agent-tasks/rules";

/** Mistakes planted on purpose. Each must make a run fail, or the test proves nothing. */
export const TASK_FAULTS = [
  "moves_while_owned",
  "news_from_blocked_groups",
  "late_answers_count",
  "stale_text_counts",
  "circles_allowed",
  "unread_results_ignored",
  "every_problem_wakes",
  "nobody_at_the_top",
  "told_to_an_earlier_owner",
] as const;
export type TaskFault = (typeof TASK_FAULTS)[number];

export type Task = {
  id: number;
  group: Group;
  state: TaskState;
  settledRevision: number;
  textRevision: number;
  owner: number | null;
  ownerEpoch: number;
  ownerTold: string | null;
  askerTold: string | null;
  needs: Set<Task>;
  neededBy: Set<Task>;
  under: Set<Task>;
  /** Which text the owner had seen when it said done. */
  doneFor: number | null;
  settledBy: number | null;
};

export type Group = {
  id: number;
  underTask: Task | null;
  askedBy: number;
  tasks: Task[];
  /** How many problems the asker with this owner epoch has been told. */
  problemsTold: { epoch: number; count: number };
  /** Chats that have owned one of its tasks. */
  takers: Set<number>;
};

export type Chat = { id: number; can: ChatCan; running: boolean };

export type SettleAnswer =
  | "settled"
  | "already_settled"
  | "not_yours"
  | "text_changed"
  | "open_under"
  | "unread_results";

export class TaskWorld {
  readonly tasks: Task[] = [];
  readonly groups: Group[] = [];
  readonly chats: Chat[];

  constructor(
    chatCount: number,
    readonly fault: TaskFault | null = null,
  ) {
    this.chats = Array.from({ length: chatCount }, (_, id) => ({
      id,
      can: "goes",
      running: false,
    }));
  }

  // Writes

  create(
    askedBy: number,
    underTask: Task | null,
    items: { owner: number | null; needs: number[] }[],
  ): Group {
    const group: Group = {
      id: this.groups.length,
      underTask,
      askedBy,
      tasks: [],
      problemsTold: { epoch: 0, count: 0 },
      takers: new Set(),
    };
    this.groups.push(group);
    for (const item of items) {
      const task: Task = {
        id: this.tasks.length,
        group,
        state: "open",
        settledRevision: 0,
        textRevision: 1,
        owner: null,
        ownerEpoch: 0,
        ownerTold: null,
        askerTold: null,
        needs: new Set(),
        neededBy: new Set(),
        under: new Set(),
        doneFor: null,
        settledBy: null,
      };
      this.tasks.push(task);
      group.tasks.push(task);
      underTask?.under.add(task);
      // Needs name earlier tasks of the same call by their place in it.
      for (const index of item.needs) this.addNeed(task, group.tasks[index]!);
      if (item.owner !== null) this.give(task, item.owner);
    }
    return group;
  }

  give(task: Task, owner: number | null): void {
    task.owner = owner;
    task.ownerEpoch += 1;
    if (owner !== null) task.group.takers.add(owner);
  }

  take(task: Task, chat: number): boolean {
    if (task.state !== "open" || task.owner !== null) return false;
    this.give(task, chat);
    return true;
  }

  /** The first free task under `parent` that can start. */
  takeNext(parent: Task, chat: number): Task | null {
    const next = [...parent.under]
      .sort((left, right) => left.id - right.id)
      .find((task) => {
        const facts = this.facts(task);
        return (
          task.state === "open" &&
          task.owner === null &&
          !facts.waitsForNeed &&
          !facts.waitsForUnder
        );
      });
    if (!next) return null;
    this.give(next, chat);
    return next;
  }

  changeText(task: Task): void {
    if (task.state === "open") task.textRevision += 1;
  }

  /** False when the link would make a circle, counting both "part of" and "needs". */
  addNeed(task: Task, needed: Task): boolean {
    if (this.fault !== "circles_allowed" && this.waitsOnTask(needed, task)) return false;
    task.needs.add(needed);
    needed.neededBy.add(task);
    return true;
  }

  settle(
    chat: number,
    task: Task,
    ownerEpoch: number,
    seenText: number,
    state: "done" | "dropped",
  ): SettleAnswer {
    if (task.owner !== chat || task.ownerEpoch !== ownerEpoch) {
      if (this.fault !== "late_answers_count") return "not_yours";
    }
    if (task.state !== "open") return "already_settled";
    if (task.textRevision !== seenText) {
      // The answer holds the new text, so the owner has been told.
      if (this.fault !== "stale_text_counts") {
        this.tellOwner(task);
        return "text_changed";
      }
    }
    if (state === "done") {
      if (this.facts(task).waitsForUnder) return "open_under";
      const unread = this.groupsUnder(task).filter((group) => this.untold(group).length > 0);
      if (unread.length > 0 && this.fault !== "unread_results_ignored") {
        for (const group of unread) this.markTold(group, this.untold(group));
        return "unread_results";
      }
    }
    task.state = state;
    task.settledRevision += 1;
    task.doneFor = seenText;
    task.settledBy = chat;
    if (state === "dropped") this.dropUnder(task);
    return "settled";
  }

  /** Dropping a task drops the open ones under it, except those needed elsewhere. */
  private dropUnder(dropped: Task): void {
    const inside = new Set<Task>();
    const collect = (task: Task) => {
      for (const under of task.under) {
        if (inside.has(under)) continue;
        inside.add(under);
        collect(under);
      }
    };
    collect(dropped);
    const neededOutside = (task: Task): boolean =>
      [...task.neededBy].some(
        (other) => other.state === "open" && other !== dropped && !inside.has(other),
      ) || [...task.under].some((under) => under.state === "open" && neededOutside(under));
    const visit = (parent: Task) => {
      for (const task of [...parent.under]) {
        if (task.state !== "open") {
          visit(task);
        } else if (neededOutside(task)) {
          this.moveUnder(task, dropped.group.underTask, dropped.group.askedBy);
        } else {
          task.state = "dropped";
          task.settledRevision += 1;
          task.settledBy = dropped.settledBy;
          visit(task);
        }
      }
    };
    visit(dropped);
  }

  /** A task that gets another place becomes a group of its own. */
  moveUnder(task: Task, parent: Task | null, askedBy: number): void {
    task.group.underTask?.under.delete(task);
    task.group.tasks = task.group.tasks.filter((other) => other !== task);
    const group: Group = {
      id: this.groups.length,
      underTask: parent,
      askedBy,
      tasks: [task],
      problemsTold: { epoch: 0, count: 0 },
      takers: new Set(task.owner === null ? [] : [task.owner]),
    };
    this.groups.push(group);
    task.group = group;
    // Another asker, whose task may well have the same owner epoch.
    task.askerTold = null;
    parent?.under.add(task);
  }

  reopen(task: Task): boolean {
    if (task.state === "open") return false;
    if (task.group.underTask && task.group.underTask.state !== "open") return false;
    task.state = "open";
    task.settledRevision += 1;
    task.doneFor = null;
    task.settledBy = null;
    // Opened again is news for the owner, like a new text.
    task.ownerTold = null;
    return true;
  }

  // What is worked out

  facts(task: Task): TaskFacts {
    return {
      id: String(task.id),
      state: task.state,
      settledRevision: task.settledRevision,
      ownerEpoch: task.ownerEpoch,
      owner: task.owner === null ? null : this.chats[task.owner]!.can,
      waitsForNeed: [...task.needs].some((need) => need.state === "open"),
      waitsForUnder: [...task.under].some((under) => under.state === "open"),
      askerEpoch: this.askerEpoch(task.group),
      askerTold: task.askerTold,
    };
  }

  askerEpoch(group: Group): number {
    if (this.fault === "told_to_an_earlier_owner") return 0;
    return group.underTask?.ownerEpoch ?? 0;
  }

  private problemsTold(group: Group): number {
    return group.problemsTold.epoch === this.askerEpoch(group) ? group.problemsTold.count : 0;
  }

  asker(group: Group): number | null {
    return group.underTask ? group.underTask.owner : group.askedBy;
  }

  untold(group: Group) {
    return group.tasks.flatMap((task) => untoldItem(this.facts(task)) ?? []);
  }

  groupsUnder(task: Task): Group[] {
    return [...new Set([...task.under].map((under) => under.group))];
  }

  private groupsWaitedFor(group: Group): Set<Group> {
    const groups = new Set<Group>();
    for (const task of group.tasks) {
      if (task.state !== "open") continue;
      for (const other of [...task.needs, ...task.under]) {
        if (other.state === "open" && other.group !== group) groups.add(other.group);
      }
    }
    return groups;
  }

  private rests(group: Group): boolean {
    if (this.fault === "moves_while_owned") {
      return !group.tasks.some(
        (task) =>
          task.state === "open" && task.owner !== null && this.chats[task.owner]!.can === "goes",
      );
    }
    const moves = groupMoves(group, {
      goes: (other) => other.tasks.some((task) => taskGoes(this.facts(task))),
      waitsFor: (other) => this.groupsWaitedFor(other),
    });
    return !moves && !this.beingTaken(group) && !this.ownerAboutToHear(group);
  }

  /** Free tasks are left, and a chat that took one of the tasks is still in a turn. */
  private beingTaken(group: Group): boolean {
    return (
      group.tasks.some((task) => askerItem(this.facts(task))?.key.includes("/free:")) &&
      [...group.takers].some((chat) => this.chats[chat]!.running && chat !== this.asker(group))
    );
  }

  /** The owner of a task in the group is about to be told about the tasks under it. */
  private ownerAboutToHear(group: Group): boolean {
    return group.tasks.some(
      (task) =>
        task.state === "open" &&
        task.owner !== null &&
        this.chats[task.owner]!.can === "goes" &&
        this.groupsUnder(task).some((under) =>
          this.fault === "news_from_blocked_groups" ? this.rests(under) : this.news(under) !== null,
        ),
    );
  }

  news(group: Group): GroupNews | null {
    return groupNews({
      untold: this.untold(group),
      problemsTold: this.fault === "every_problem_wakes" ? 0 : this.problemsTold(group),
      rests: () => this.rests(group),
    });
  }

  /** What a chat would be told if its turn started now. */
  chatNews(chat: number): { tasks: Task[]; groups: Group[] } {
    return {
      tasks: this.tasks.filter((task) => {
        if (task.state !== "open" || task.owner !== chat) return false;
        return !this.facts(task).waitsForNeed && task.ownerTold !== this.ownerKey(task);
      }),
      groups: this.groups.filter(
        (group) =>
          this.asker(group) === chat &&
          (group.underTask === null || group.underTask.state === "open") &&
          this.news(group) !== null,
      ),
    };
  }

  ownerKey(task: Task): string {
    return `${task.ownerEpoch}:${task.textRevision}`;
  }

  tellOwner(task: Task): void {
    task.ownerTold = this.ownerKey(task);
  }

  markTold(group: Group, items: { taskId: string; key: string; problem: boolean }[]): void {
    const before = this.problemsTold(group);
    for (const item of items) this.tasks[Number(item.taskId)]!.askerTold = item.key;
    group.problemsTold = {
      epoch: this.askerEpoch(group),
      count: before + items.filter((item) => item.problem).length,
    };
  }

  /** Tasks the chat can work on now. */
  workable(chat: number): Task[] {
    return this.tasks.filter((task) => task.owner === chat && taskGoes(this.facts(task)));
  }

  /**
   * Groups the chat has been told about and that nothing but the chat itself
   * can move: it was stopped before it acted, or chose to wait. Its goal
   * engine continues it, like any chat that owns work.
   */
  leftToAct(chat: number): Group[] {
    return this.groups.filter(
      (group) =>
        group.underTask?.owner === chat &&
        group.underTask.state === "open" &&
        !this.facts(group.underTask).waitsForNeed &&
        group.tasks.some((task) => task.state === "open") &&
        this.untold(group).length === 0 &&
        this.rests(group),
    );
  }

  /** Whether `from` can only be finished after `to`, following both kinds of links. */
  private waitsOnTask(from: Task, to: Task): boolean {
    const seen = new Set<Task>([from]);
    const next = [from];
    while (next.length > 0) {
      const task = next.pop()!;
      if (task === to) return true;
      for (const other of [...task.needs, ...task.under]) {
        if (seen.has(other)) continue;
        seen.add(other);
        next.push(other);
      }
    }
    return false;
  }
}
